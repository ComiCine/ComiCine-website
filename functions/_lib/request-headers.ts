/**
 * ComiCine - serverless personal website and admin system
 * Copyright (C) 2026-Present ComiCine
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { Env } from "./env";
import { requestUrl } from "./routing";

const SAFE_VALUES: Record<string, Set<string>> = {
  "sec-fetch-dest": new Set(["document", "empty", "iframe", "image", "script", "style", "font", "video", "audio"]),
  "sec-fetch-mode": new Set(["navigate", "cors", "no-cors", "same-origin", "websocket"]),
  "sec-fetch-site": new Set(["same-origin", "same-site", "cross-site", "none"]),
};
const as64 = (bytes: Uint8Array): string => btoa(Array.from(bytes, (x) => String.fromCharCode(x)).join(""));

/** Capture requests from the first external IP during a short diagnostic window. */
export async function captureRequestHeaders(env: Env, request: Request): Promise<void> {
  try {
    const redacted: Record<string, string> = {};
    for (const [name, value] of request.headers) {
      redacted[name] = SAFE_VALUES[name]?.has(value) ? value : "[redacted]";
    }
    console.log(JSON.stringify({ event: "request_headers", headers: redacted }));
    const receivedAt = new Date().toISOString();
    const ip = request.headers.get("CF-Connecting-IP")?.trim();
    const url = requestUrl(request);
    const ua = request.headers.get("User-Agent") ?? "";
    if (!env.DB || !ip || url.pathname === "/_health" || /^ComiCine-(Status|Probe)\//i.test(ua)) return;
    const current = await env.DB.prepare("SELECT nonce FROM request_header_capture WHERE id = 1 AND state IN ('stream_armed','stream_active') AND expires_at > unixepoch()").first<{ nonce: string }>();
    if (!current) return;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${current.nonce}:${ip}`));
    const targetHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    const row = await env.DB.prepare(`UPDATE request_header_capture SET
      target_hash = CASE WHEN state = 'stream_armed' THEN ? ELSE target_hash END,
      capture_until = CASE WHEN state = 'stream_armed' THEN unixepoch() + 120 ELSE capture_until END,
      expires_at = CASE WHEN state = 'stream_armed' THEN unixepoch() + 180 ELSE expires_at END,
      capture_count = capture_count + 1,
      state = 'stream_active'
      WHERE id = 1 AND nonce = ? AND ((state = 'stream_armed' AND expires_at > unixepoch())
        OR (state = 'stream_active' AND target_hash = ? AND capture_until > unixepoch() AND capture_count <= 500))
      RETURNING public_key, nonce, expires_at, capture_count`)
      .bind(targetHash, current.nonce, targetHash).first<{ public_key: string; nonce: string; expires_at: number; capture_count: number }>();
    if (!row || row.capture_count > 500) return;
    const key = await crypto.subtle.importKey("jwk", JSON.parse(row.public_key), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
    const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const payload = new TextEncoder().encode(JSON.stringify({ timestamp: receivedAt, method: request.method, url: request.url, headers: Object.fromEntries(request.headers), cf: (request as Request & { cf?: unknown }).cf ?? null }));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, payload);
    const raw = await crypto.subtle.exportKey("raw", aes);
    const wrapped = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, key, raw);
    const result = JSON.stringify({ iv: as64(iv), ciphertext: as64(new Uint8Array(ciphertext)), key: as64(new Uint8Array(wrapped)) });
    await env.DB.prepare(`INSERT INTO request_header_capture_items (nonce, result, expires_at)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM request_header_capture WHERE id = 1 AND nonce = ? AND state = 'stream_active' AND expires_at > unixepoch())`)
      .bind(row.nonce, result, row.expires_at, row.nonce).run();
  } catch {
    // Diagnostics must never affect request handling.
  }
}
