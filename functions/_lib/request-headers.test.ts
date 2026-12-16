/**
 * ComiCine - serverless personal website and admin system
 * Copyright (C) 2026-Present ComiCine
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { describe, expect, it, vi } from "vitest";
import { captureRequestHeaders } from "./request-headers";
import type { Env } from "./env";

const token = "a".repeat(64);
describe("request header capture", () => {
  it("ignores ordinary and monitoring requests without diagnostics or storage", async () => {
    const prepare = vi.fn();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const env = { DB: { prepare } } as unknown as Env;
    for (const request of [new Request("https://example.com/"), new Request("https://example.com/", { headers: { "X-ComiCine-Diagnostic": "invalid" } }), new Request("https://example.com/_health", { headers: { "X-ComiCine-Diagnostic": token } })]) await captureRequestHeaders(env, request);
    expect(prepare).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });
  it("ignores unrecognized or expired credentials and fails open on storage errors", async () => {
    const first = vi.fn().mockResolvedValue(null);
    const env = { DB: { prepare: () => ({ bind: () => ({ first }) }) } } as unknown as Env;
    await captureRequestHeaders(env, new Request("https://example.com", { headers: { "X-ComiCine-Diagnostic": token } }));
    expect(first).toHaveBeenCalledOnce();
    const broken = { DB: { prepare: () => { throw new Error("unavailable"); } } } as unknown as Env;
    await expect(captureRequestHeaders(broken, new Request("https://example.com", { headers: { "X-ComiCine-Diagnostic": token } }))).resolves.toBeUndefined();
  });
  it("encrypts only explicitly permitted values", async () => {
    const keys = await crypto.subtle.generateKey({ name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["encrypt", "decrypt"]);
    const publicKey = JSON.stringify(await crypto.subtle.exportKey("jwk", keys.publicKey));
    let result = "";
    const binds: unknown[] = [];
    const db = { prepare: (sql: string) => sql.startsWith("UPDATE")
      ? { bind: (...args: unknown[]) => { binds.push(...args); return { first: async () => ({ public_key: publicKey, nonce: "test", expires_at: 9999999999, capture_count: 1 }) }; } }
      : { bind: (_nonce: string, value: string) => ({ run: async () => { result = value; } }) } };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await captureRequestHeaders({ DB: db } as unknown as Env, new Request("https://example.com/path?secret=querysecret", { headers: { "X-ComiCine-Diagnostic": token, cookie: "cookiesecret", authorization: "authsecret", "Cf-Access-Jwt-Assertion": "accesssecret", "Sec-Fetch-Mode": "navigate" } }));
    const value = JSON.parse(result);
    const unb64 = (s: string) => Uint8Array.from(atob(s), (x) => x.charCodeAt(0));
    const raw = await crypto.subtle.decrypt({ name: "RSA-OAEP" }, keys.privateKey, unb64(value.key));
    const aes = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
    const data = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(value.iv) }, aes, unb64(value.ciphertext)));
    expect(JSON.parse(data)).toEqual({ headers: { "sec-fetch-mode": "navigate" } });
    expect(JSON.stringify([data, result, binds, log.mock.calls])).not.toMatch(/cookiesecret|authsecret|accesssecret|querysecret|a{64}/);
    log.mockRestore();
  });
});
