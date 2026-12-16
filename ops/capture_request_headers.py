#!/usr/bin/env python3

# ComiCine - serverless personal website and admin system
# Copyright (C) 2026-Present ComiCine
# SPDX-License-Identifier: AGPL-3.0-or-later

"""Capture explicitly enrolled diagnostic requests for 120 seconds."""

from __future__ import annotations

import base64
import hashlib
import http.client
import json
import os
import secrets
import sys
import tempfile
import time
from pathlib import Path

import certifi
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from ops import d1_client  # noqa: E402


def b64num(n: int) -> str:
    return base64.urlsafe_b64encode(n.to_bytes((n.bit_length() + 7) // 8, "big")).rstrip(b"=").decode()


SAFE_VALUES = {
    "sec-fetch-dest": {"document", "empty", "iframe", "image", "script", "style", "font", "video", "audio"},
    "sec-fetch-mode": {"navigate", "cors", "no-cors", "same-origin", "websocket"},
    "sec-fetch-site": {"same-origin", "same-site", "cross-site", "none"},
}


def safe_payload(payload: dict) -> dict:
    headers = payload.get("headers", {})
    if not isinstance(headers, dict):
        headers = {}
    return {"headers": {name: value for name, value in headers.items()
                        if name in SAFE_VALUES and isinstance(value, str) and value in SAFE_VALUES[name]}}


def main() -> int:
    os.environ.setdefault("SSL_CERT_FILE", certifi.where())
    cfg = d1_client.cloudflare_config(d1_client.load_env(ROOT / "secrets/webauthn.env"))
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    nums = key.public_key().public_numbers()
    public_key = json.dumps({"kty": "RSA", "n": b64num(nums.n), "e": b64num(nums.e), "alg": "RSA-OAEP-256", "ext": True}, separators=(",", ":"))
    nonce = secrets.token_hex(16)
    credential = secrets.token_hex(32)
    credential_hash = hashlib.sha256(credential.encode()).hexdigest()
    credential_path = None

    def query(sql: str) -> list[dict]:
        for attempt in range(4):
            try:
                return d1_client.d1_query(cfg, sql)
            except Exception as exc:
                if attempt == 3 or not (isinstance(exc, http.client.IncompleteRead) or d1_client.is_transient_cloudflare_error(exc)):
                    raise
                time.sleep(0.5 * (attempt + 1))
        raise RuntimeError("D1 query failed")

    query("CREATE TABLE IF NOT EXISTS request_header_capture (id INTEGER PRIMARY KEY, state TEXT NOT NULL, public_key TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL, result TEXT)")
    query("DELETE FROM request_header_capture WHERE expires_at <= unixepoch()")
    try:
        query(f"INSERT OR IGNORE INTO request_header_capture (id,state,public_key,nonce,expires_at,target_hash) VALUES (1,'stream_armed','{public_key}','{nonce}',unixepoch()+120,'{credential_hash}')")
        if not query(f"SELECT nonce FROM request_header_capture WHERE id=1 AND nonce='{nonce}' AND expires_at > unixepoch()"):
            print("A capture is already active.", file=sys.stderr)
            return 1
        with tempfile.NamedTemporaryFile(mode="w", prefix="comicine-diagnostic-", delete=False) as token_file:
            credential_path = token_file.name
            token_file.write(credential)
        print(f"Diagnostic credential file: {credential_path}", file=sys.stderr, flush=True)
        print("Send its contents in the X-ComiCine-Diagnostic request header. Waiting 120 seconds.", file=sys.stderr, flush=True)
        wait_until = time.monotonic() + 120
        cursor = 0
        active = False
        total = 0
        retry_until = wait_until + 180
        retry_reported = False
        page_size = 5
        while True:
            try:
                rows = query(f"SELECT state, capture_count, capture_until, unixepoch() AS now FROM request_header_capture WHERE id=1 AND nonce='{nonce}'")
                items = query(f"SELECT id, result FROM request_header_capture_items WHERE nonce='{nonce}' AND id>{cursor} ORDER BY id LIMIT {page_size}")
            except Exception as exc:
                if not (isinstance(exc, http.client.IncompleteRead) or d1_client.is_transient_cloudflare_error(exc)):
                    raise
                page_size = 1
                if time.monotonic() >= retry_until:
                    print("Capture incomplete: connection did not recover before the capture expired.", file=sys.stderr)
                    return 1
                if not retry_reported:
                    print("Connection interrupted; retrying capture.", file=sys.stderr, flush=True)
                    retry_reported = True
                time.sleep(2)
                continue
            retry_reported = False
            if not rows:
                print("Capture incomplete: capture expired before all results could be retrieved.", file=sys.stderr)
                return 1
            state = rows[0]
            if state["state"] == "stream_active" and not active:
                active = True
                print("Capturing enrolled requests for 120 seconds.", file=sys.stderr, flush=True)
            for item in items:
                result = json.loads(item["result"])
                aes_key = key.decrypt(base64.b64decode(result["key"]), padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None))
                plaintext = AESGCM(aes_key).decrypt(base64.b64decode(result["iv"]), base64.b64decode(result["ciphertext"]), None)
                print(json.dumps(safe_payload(json.loads(plaintext)), ensure_ascii=False), flush=True)
                cursor = item["id"]
                total += 1
            if active and state["now"] >= state["capture_until"] + 5 and not items:
                if state["capture_count"] > 500:
                    print("Capture limit reached: only the first 500 requests were recorded.", file=sys.stderr)
                expected = min(state["capture_count"], 500)
                if total < expected:
                    print(f"Capture incomplete: {expected - total} claimed requests could not be retrieved.", file=sys.stderr)
                if total < expected or state["capture_count"] > 500:
                    print(f"Capture incomplete: {total} requests retrieved.", file=sys.stderr)
                    return 1
                print(f"Capture complete: {total} requests.", file=sys.stderr)
                return 0
            if not active and time.monotonic() >= wait_until:
                print("Capture timed out.", file=sys.stderr)
                return 1
            if not items:
                time.sleep(1)
    finally:
        if credential_path is not None:
            Path(credential_path).unlink(missing_ok=True)
        try:
            query(f"DELETE FROM request_header_capture_items WHERE nonce='{nonce}'")
            query(f"DELETE FROM request_header_capture WHERE id=1 AND nonce='{nonce}'")
        except Exception:
            print("Could not remove capture; it will expire and be cleaned up automatically.", file=sys.stderr)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130) from None
