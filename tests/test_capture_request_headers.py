#!/usr/bin/env python3

# ComiCine - serverless personal website and admin system
# Copyright (C) 2026-Present ComiCine
# SPDX-License-Identifier: AGPL-3.0-or-later

import base64
import http.client
import json
import re

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from ops import capture_request_headers as capture


def test_command_decrypts_response_and_removes_capture(monkeypatch, capsys):
    calls = []
    state = {}

    def query(_cfg, sql):
        calls.append(sql)
        if sql.startswith("INSERT"):
            public = json.loads(re.search(r"'({.*?})'", sql).group(1))
            def decode(s):
                return int.from_bytes(base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)), "big")
            key = rsa.RSAPublicNumbers(decode(public["e"]), decode(public["n"])).public_key()
            aes_key = bytes(range(32))
            iv = bytes(range(12))
            result = {
                "key": base64.b64encode(key.encrypt(aes_key, padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None))).decode(),
                "iv": base64.b64encode(iv).decode(),
                "ciphertext": base64.b64encode(AESGCM(aes_key).encrypt(iv, b'{"headers":{"cookie":"secret"}}', None)).decode(),
            }
            state["result"] = json.dumps(result)
        if sql.startswith("SELECT nonce"):
            return [{"nonce": "owned"}]
        if sql.startswith("SELECT state"):
            return [{"state": "stream_active", "capture_count": 1, "capture_until": 100, "now": 105}]
        if sql.startswith("SELECT id, result"):
            return [{"id": 1, "result": state["result"]}] if "id>0 " in sql else []
        return []

    monkeypatch.setattr(capture.d1_client, "d1_query", query)
    assert capture.main() == 0
    assert json.loads(capsys.readouterr().out)["headers"]["cookie"] == "secret"
    assert calls[-1].startswith("DELETE FROM request_header_capture WHERE id=1 AND nonce=")


def test_capture_retries_incomplete_insert_and_confirms_ownership(monkeypatch, capsys):
    calls = []

    def query(_cfg, sql):
        calls.append(sql)
        if sql.startswith("INSERT") and sum(s.startswith("INSERT") for s in calls) == 1:
            raise http.client.IncompleteRead(b"", 10)
        if sql.startswith("SELECT nonce"):
            return []
        return []

    monkeypatch.setattr(capture.d1_client, "d1_query", query)
    monkeypatch.setattr(capture.time, "sleep", lambda _: None)
    assert capture.main() == 1
    assert sum(s.startswith("INSERT OR IGNORE") for s in calls) == 2
    assert calls[-1].startswith("DELETE FROM request_header_capture WHERE id=1 AND nonce=")
    assert "already active" in capsys.readouterr().err


def test_capture_recovers_after_repeated_incomplete_reads(monkeypatch, capsys):
    attempts = 0
    page_sizes = []

    def query(_cfg, sql):
        nonlocal attempts
        if sql.startswith("SELECT nonce"):
            return [{"nonce": "owned"}]
        if sql.startswith("SELECT state"):
            return [{"state": "stream_active", "capture_count": 0, "capture_until": 100, "now": 105}]
        if sql.startswith("SELECT id, result"):
            attempts += 1
            page_sizes.append(sql.rsplit(" ", 1)[-1])
            if attempts <= 5:
                raise http.client.IncompleteRead(b"", 100)
        return []

    monkeypatch.setattr(capture.d1_client, "d1_query", query)
    monkeypatch.setattr(capture.time, "sleep", lambda _: None)
    assert capture.main() == 0
    assert attempts == 6
    assert page_sizes[:4] == ["5"] * 4
    assert page_sizes[4:] == ["1"] * 2
    assert "Connection interrupted; retrying capture." in capsys.readouterr().err


def test_capture_returns_failure_when_records_missing(monkeypatch, capsys):
    def query(_cfg, sql):
        if sql.startswith("SELECT nonce"):
            return [{"nonce": "owned"}]
        if sql.startswith("SELECT state"):
            return [{"state": "stream_active", "capture_count": 2, "capture_until": 100, "now": 105}]
        return []

    monkeypatch.setattr(capture.d1_client, "d1_query", query)
    assert capture.main() == 1
    assert "Capture incomplete" in capsys.readouterr().err


def test_claim_only_succeeds_once_with_sqlite():
    import sqlite3

    db = sqlite3.connect(":memory:")
    migration = (capture.ROOT / "ops/migrations/025_request_header_capture.sql").read_text()
    db.executescript(migration)
    db.execute("INSERT INTO request_header_capture VALUES (1, 'armed', 'key', 'nonce', unixepoch()+120, NULL)")
    sql = "UPDATE request_header_capture SET state = 'claimed' WHERE id = 1 AND state = 'armed' AND expires_at > unixepoch() RETURNING public_key, nonce"
    assert db.execute(sql).fetchone() == ("key", "nonce")
    assert db.execute(sql).fetchone() is None


def test_first_ip_is_locked_and_window_is_bounded():
    import sqlite3

    db = sqlite3.connect(":memory:")
    db.executescript((capture.ROOT / "ops/migrations/025_request_header_capture.sql").read_text())
    db.executescript((capture.ROOT / "ops/migrations/026_request_header_stream.sql").read_text())
    db.execute("INSERT INTO request_header_capture (id,state,public_key,nonce,expires_at) VALUES (1,'stream_armed','key','nonce',unixepoch()+120)")
    sql = """UPDATE request_header_capture SET
      target_hash = CASE WHEN state = 'stream_armed' THEN ? ELSE target_hash END,
      capture_until = CASE WHEN state = 'stream_armed' THEN unixepoch() + 120 ELSE capture_until END,
      expires_at = CASE WHEN state = 'stream_armed' THEN unixepoch() + 180 ELSE expires_at END,
      capture_count = capture_count + 1, state = 'stream_active'
      WHERE id = 1 AND nonce = ? AND ((state = 'stream_armed' AND expires_at > unixepoch())
        OR (state = 'stream_active' AND target_hash = ? AND capture_until > unixepoch() AND capture_count <= 500))
      RETURNING capture_count"""
    assert db.execute(sql, ("first", "nonce", "first")).fetchone() == (1,)
    assert db.execute(sql, ("other", "nonce", "other")).fetchone() is None
    assert db.execute(sql, ("first", "nonce", "first")).fetchone() == (2,)
    db.execute("UPDATE request_header_capture SET capture_count=500")
    assert db.execute(sql, ("first", "nonce", "first")).fetchone() == (501,)
    assert db.execute(sql, ("first", "nonce", "first")).fetchone() is None
    db.execute("UPDATE request_header_capture SET capture_count=2,capture_until=unixepoch()-1")
    assert db.execute(sql, ("first", "nonce", "first")).fetchone() is None
