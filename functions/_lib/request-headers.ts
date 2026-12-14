/**
 * ComiCine - serverless personal website and admin system
 * Copyright (C) 2026-Present ComiCine
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { Env } from "./env";

const SAFE_VALUES: Record<string, Set<string>> = {
  "sec-fetch-dest": new Set(["document", "empty", "iframe", "image", "script", "style", "font", "video", "audio"]),
  "sec-fetch-mode": new Set(["navigate", "cors", "no-cors", "same-origin", "websocket"]),
  "sec-fetch-site": new Set(["same-origin", "same-site", "cross-site", "none"]),
};
const as64 = (bytes: Uint8Array): string => btoa(Array.from(bytes, (x) => String.fromCharCode(x)).join(""));

/** Log an allowlisted subset, then fulfill at most one encrypted capture request. */
export async function captureRequestHeaders(env: Env, request: Request): Promise<void> {
  try {
    const redacted: Record<string, string> = {};
    for (const [name, value] of request.headers) {
      redacted[name] = SAFE_VALUES[name]?.has(value)
        ? value : "[redacted]";
    }
    console.log(JSON.stringify({ event: "request_headers", headers: redacted }));
    if (!env.DB) return;
    const row = await env.DB.prepare("UPDATE request_header_capture SET state = 'claimed' WHERE id = 1 AND state = 'armed' AND expires_at > unixepoch() RETURNING public_key, nonce")
      .first<{ public_key: string; nonce: string }>();
    if (!row) return;
    const key = await crypto.subtle.importKey("jwk", JSON.parse(row.public_key), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
    const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const payload = new TextEncoder().encode(JSON.stringify({ method: request.method, url: request.url, headers: Object.fromEntries(request.headers) }));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, payload);
    const raw = await crypto.subtle.exportKey("raw", aes);
    const wrapped = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, key, raw);
    const result = JSON.stringify({ iv: as64(iv), ciphertext: as64(new Uint8Array(ciphertext)), key: as64(new Uint8Array(wrapped)) });
    await env.DB.prepare("UPDATE request_header_capture SET state = 'done', result = ? WHERE id = 1 AND nonce = ? AND state = 'claimed' AND expires_at > unixepoch()")
      .bind(result, row.nonce).run();
  } catch {
    // Diagnostics must never affect request handling.
  }
}
