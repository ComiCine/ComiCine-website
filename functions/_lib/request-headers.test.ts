/**
 * ComiCine - serverless personal website and admin system
 * Copyright (C) 2026-Present ComiCine
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { describe, expect, it, vi } from "vitest";
import { captureRequestHeaders } from "./request-headers";
import type { Env } from "./env";

describe("request header capture", () => {
  it("redacts credentials and fails open", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const env = { DB: { prepare: () => { throw new Error("unavailable"); } } } as unknown as Env;
    await expect(captureRequestHeaders(env, new Request("https://example.com", { headers: { "CF-Connecting-IP": "192.0.2.1", Cookie: "secret=123", "Sec-Fetch-Mode": "navigate" } }))).resolves.toBeUndefined();
    const output = JSON.parse(String(log.mock.calls[0][0]));
    expect(output.headers.cookie).toBe("[redacted]");
    expect(output.headers["sec-fetch-mode"]).toBe("navigate");
    log.mockRestore();
  });
  it("ignores monitoring requests before querying storage", async () => {
    const prepare = vi.fn();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const env = { DB: { prepare } } as unknown as Env;
    await captureRequestHeaders(env, new Request("https://example.com/_health", { headers: { "CF-Connecting-IP": "192.0.2.1" } }));
    await captureRequestHeaders(env, new Request("https://example.com/", { headers: { "CF-Connecting-IP": "192.0.2.1", "User-Agent": "ComiCine-Status/2.0" } }));
    expect(prepare).not.toHaveBeenCalled();
    log.mockRestore();
  });
  it("encrypts raw headers for the registered key", async () => {
    const keys = await crypto.subtle.generateKey({ name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["encrypt", "decrypt"]);
    const publicKey = JSON.stringify(await crypto.subtle.exportKey("jwk", keys.publicKey));
    let result = "";
    const db = { prepare: (sql: string) => sql.startsWith("SELECT nonce")
      ? { first: async () => ({ nonce: "test" }) }
      : sql.startsWith("UPDATE request_header_capture")
        ? { bind: () => ({ first: async () => ({ public_key: publicKey, nonce: "test", expires_at: 9999999999, capture_count: 1 }) }) }
        : { bind: (_nonce: string, value: string) => ({ run: async () => { result = value; return { success: true }; } }) } };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await captureRequestHeaders({ DB: db } as unknown as Env, new Request("https://example.com/", { headers: { "CF-Connecting-IP": "192.0.2.1", cookie: "session=private" } }));
    expect(result).not.toContain("session=private");
    const value = JSON.parse(result);
    const unb64 = (s: string) => Uint8Array.from(atob(s), (x) => x.charCodeAt(0));
    const raw = await crypto.subtle.decrypt({ name: "RSA-OAEP" }, keys.privateKey, unb64(value.key));
    const aes = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
    const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(value.iv) }, aes, unb64(value.ciphertext));
    expect(JSON.parse(new TextDecoder().decode(data)).headers.cookie).toBe("session=private");
    log.mockRestore();
  });
});
