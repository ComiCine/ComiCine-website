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

/** Capture only requests explicitly enrolled in an active diagnostic session. */
export async function captureRequestHeaders(env: Env, request: Request): Promise<void> {
  try {
    const credential = request.headers.get("X-ComiCine-Diagnostic") ?? "";
    if (!/^[a-f0-9]{64}$/.test(credential) || !env.DB ||
        requestUrl(request).pathname === "/_health" ||
        /^ComiCine-(Status|Probe)\//i.test(request.headers.get("User-Agent") ?? "")) return;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(credential));
    const targetHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    const row = await env.DB.prepare(`UPDATE request_header_capture SET
      capture_until = CASE WHEN state = 'stream_armed' THEN unixepoch() + 120 ELSE capture_until END,
      expires_at = CASE WHEN state = 'stream_armed' THEN unixepoch() + 180 ELSE expires_at END,
      capture_count = capture_count + 1,
      state = 'stream_active'
      WHERE id = 1 AND target_hash = ? AND expires_at > unixepoch()
        AND (state = 'stream_armed' OR (state = 'stream_active' AND capture_until > unixepoch() AND capture_count <= 500))
      RETURNING public_key, nonce, expires_at, capture_count`)
      .bind(targetHash).first<{ public_key: string; nonce: string; expires_at: number; capture_count: number }>();
    if (!row || row.capture_count > 500) return;
    const headers: Record<string, string> = {};
    for (const [name, values] of Object.entries(SAFE_VALUES)) {
      const value = request.headers.get(name);
      if (value && values.has(value)) headers[name] = value;
    }
    const key = await crypto.subtle.importKey("jwk", JSON.parse(row.public_key), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
    const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const payload = new TextEncoder().encode(JSON.stringify({ headers }));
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
