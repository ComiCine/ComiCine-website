/**
 * ComiCine - serverless personal website and admin system
 *
 * Copyright (C) 2026-Present ComiCine
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Section 7 additional terms apply when the work is used under GNU AGPL v3.
 * See ADDITIONAL_TERMS.txt.
 */

/** Unit tests for HMAC session cookies and the D1 session revocation table. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "./env";
import { execute, queryAll } from "./d1";
import { hmacSha256Hex, toB64Url } from "./crypto";
import {
  ADMIN_REQUIRED_MESSAGE,
  AuthSessionUnavailableError,
  REAUTH_REQUIRED_MESSAGE,
  clearLegacySessionCookie,
  clearSessionCookie,
  configErrorResponse,
  createAuthSession,
  createSessionCookie,
  readSession,
  renewSessionCookie,
  requireAdminSession,
  requireAuth,
  requireRecentAdminSession,
  revokeAuthSession,
  runtimeConfigError,
} from "./session";

vi.mock("./d1", () => ({
  execute: vi.fn(),
  queryAll: vi.fn(),
}));

const env: Env = {
  DB: {},
  SESSION_HMAC_KEY: "test-session-hmac-key",
} as Env;

function sessionData(prefix = ""): any {
  return {
    sid: `${prefix}sid-1`,
    sub: "user-1",
    user: { email: "a@example.com", name: "A" },
    role: "admin",
    authAt: Math.floor(Date.now() / 1000),
  };
}

function requestWith(cookie: string): Request {
  return new Request("https://visitor.comicine.com/api", {
    headers: { Cookie: cookie },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(execute).mockResolvedValue(true);
  vi.mocked(queryAll).mockResolvedValue([]);
});

describe("session cookie", () => {
  it("round-trips a valid host-only session with sid", async () => {
    const header = await createSessionCookie(env, sessionData());
    // The `__Host-` prefix makes the browser reject any copy carrying Domain, missing Secure, or
    // Path=/; assert the attributes that satisfy the prefix rather than only the name.
    expect(header.startsWith("__Host-comicine_session=")).toBe(true);
    expect(header).not.toContain("Domain=");
    expect(header).toContain("Path=/");
    expect(header).toContain("Secure");
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    const session = await readSession(env, header);
    expect(session?.sid).toBe("sid-1");
    expect(session?.sub).toBe("user-1");
    expect(session?.role).toBe("admin");
  });

  it("rejects the retired cookie name", async () => {
    const header = await createSessionCookie(env, sessionData());
    const legacy = header.replace(/^__Host-comicine_session=/, "comicine_session=");
    expect(legacy.startsWith("comicine_session=")).toBe(true);
    expect(await readSession(env, legacy.split(";")[0])).toBeNull();
  });

  it("prefers the __Host- cookie when both names are present", async () => {
    const current = (await createSessionCookie(env, sessionData("new-"))).split(";")[0];
    const legacy = (await createSessionCookie(env, sessionData("old-")))
      .replace(/^__Host-comicine_session=/, "comicine_session=")
      .split(";")[0];
    expect((await readSession(env, `${current}; ${legacy}`))?.sid).toBe("new-sid-1");
    expect((await readSession(env, `${legacy}; ${current}`))?.sid).toBe("new-sid-1");
  });

  it("rejects a legacy token authenticated after the rename cutoff", async () => {
    const header = await createSessionCookie(env, {
      ...sessionData(),
      authAt: Math.floor(Date.now() / 1000),
    });
    const prefixed = header.split(";")[0];
    const legacy = prefixed.replace(/^__Host-comicine_session=/, "comicine_session=");
    expect((await readSession(env, prefixed))?.sid).toBe("sid-1");
    expect(await readSession(env, legacy)).toBeNull();
  });

  it("accepts an unexpired 30-day token when authentication is older than 15 minutes", async () => {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      ...sessionData(),
      authAt: now - 901,
      exp: now + 2_592_000,
    };
    const encoded = toB64Url(new TextEncoder().encode(JSON.stringify(payload)));
    const token = `${encoded}.${await hmacSha256Hex(env.SESSION_HMAC_KEY!, JSON.stringify(payload))}`;
    expect((await readSession(env, `__Host-comicine_session=${token}`))?.sid).toBe("sid-1");
  });

  it("clears both session cookie names without Domain", () => {
    const current = clearSessionCookie();
    const legacy = clearLegacySessionCookie();
    expect(current.startsWith("__Host-comicine_session=;")).toBe(true);
    expect(legacy.startsWith("comicine_session=;")).toBe(true);
    for (const header of [current, legacy]) {
      expect(header).toContain("Path=/");
      expect(header).toContain("Secure");
      expect(header).toContain("Max-Age=0");
      expect(header).not.toContain("Domain=");
    }
  });

  it("rejects tampered tokens", async () => {
    const header = await createSessionCookie(env, sessionData());
    const dot = header.lastIndexOf(".");
    const originalPayload = header.slice(header.indexOf("=") + 1, dot);
    const decoded = Buffer.from(originalPayload, "base64url").toString();
    const tamperedPayload = Buffer.from(decoded.replace("user-1", "user-2")).toString("base64url");
    const tampered = header.replace(originalPayload, tamperedPayload);
    expect(await readSession(env, tampered)).toBeNull();
  });

  it("rejects malformed session payloads", async () => {
    const header = await createSessionCookie(env, sessionData());
    const dot = header.lastIndexOf(".");
    const originalPayload = header.slice(header.indexOf("=") + 1, dot);
    const decoded = Buffer.from(originalPayload, "base64url").toString();
    const badPayload = Buffer.from(decoded.replace('"sid":"sid-1"', '"sid":""')).toString("base64url");
    const tampered = header.replace(originalPayload, badPayload);
    expect(await readSession(env, tampered)).toBeNull();
  });

  it("rejects a cookie with malformed percent encoding", async () => {
    await expect(readSession(env, "__Host-comicine_session=%" as string)).resolves.toBeNull();
  });
});

describe("rolling sessions", () => {
  it("renews an active session near expiry without changing authentication time", async () => {
    const now = Math.floor(Date.now() / 1000);
    const data = { ...sessionData(), authAt: now - 90 * 86400, exp: now + 60 };
    const payload = JSON.stringify(data);
    const token = `${toB64Url(new TextEncoder().encode(payload))}.${await hmacSha256Hex(env.SESSION_HMAC_KEY!, payload)}`;
    vi.mocked(queryAll).mockResolvedValue([{ sid: data.sid, sub: data.sub, role: data.role, exp: now + 60, revoked_at: null }]);
    const result = await renewSessionCookie(env, requestWith(`__Host-comicine_session=${token}`));
    expect(result).not.toBeNull();
    expect((await readSession(env, result))?.authAt).toBe(data.authAt);
    expect(vi.mocked(execute).mock.calls[0][1]).toContain("revoked_at IS NULL");
  });

  it("does not renew a revoked session", async () => {
    const now = Math.floor(Date.now() / 1000);
    const data = { ...sessionData(), exp: now + 60 };
    const payload = JSON.stringify(data);
    const token = `${toB64Url(new TextEncoder().encode(payload))}.${await hmacSha256Hex(env.SESSION_HMAC_KEY!, payload)}`;
    vi.mocked(queryAll).mockResolvedValue([{ sid: data.sid, sub: data.sub, role: data.role, exp: now + 60, revoked_at: now }]);
    expect(await renewSessionCookie(env, requestWith(`__Host-comicine_session=${token}`))).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("auth_sessions revoke table", () => {
  it("checks the D1 record before allowing requireAuth", async () => {
    const header = await createSessionCookie(env, sessionData());
    vi.mocked(queryAll).mockResolvedValue([{
      sid: "sid-1",
      sub: "user-1",
      role: "admin",
      auth_at: 1,
      exp: Math.floor(Date.now() / 1000) + 300,
      revoked_at: null,
    }]);
    const session = await requireAuth(env, requestWith(header));
    expect(session?.sid).toBe("sid-1");
    expect(vi.mocked(queryAll).mock.calls[0][1]).toContain("FROM auth_sessions");
  });

  it("downgrades an existing public@ visitor session to viewer", async () => {
    const header = await createSessionCookie(env, {
      ...sessionData(),
      user: { email: "public@comicine.com", name: "Public" },
    });
    vi.mocked(queryAll).mockResolvedValue([{
      sid: "sid-1",
      sub: "user-1",
      role: "admin",
      auth_at: 1,
      exp: Math.floor(Date.now() / 1000) + 300,
      revoked_at: null,
    }]);

    const session = await requireAuth(env, requestWith(header));

    expect(session?.role).toBe("viewer");
  });

  it("invalidates an existing public@ account session", async () => {
    const header = await createSessionCookie(env, {
      ...sessionData(),
      user: { email: "public@comicine.com", name: "Public" },
    });
    vi.mocked(queryAll).mockResolvedValue([{
      sid: "sid-1",
      sub: "user-1",
      role: "admin",
      auth_at: 1,
      exp: Math.floor(Date.now() / 1000) + 300,
      revoked_at: null,
    }]);

    const session = await requireAuth(
      env,
      new Request("https://account.comicine.com/api", { headers: { Cookie: header } }),
    );

    expect(session).toBeNull();
  });

  it("does not allow a revoked session", async () => {
    const header = await createSessionCookie(env, sessionData());
    vi.mocked(queryAll).mockResolvedValue([{
      sid: "sid-1",
      sub: "user-1",
      role: "admin",
      auth_at: 1,
      exp: Math.floor(Date.now() / 1000) + 300,
      revoked_at: 123,
    }]);
    const session = await requireAuth(env, requestWith(header));
    expect(session).toBeNull();
  });

  it("does not authorize a retired cookie through the revocation table", async () => {
    const header = await createSessionCookie(env, sessionData());
    const legacy = header
      .replace(/^__Host-comicine_session=/, "comicine_session=")
      .split(";")[0];
    vi.mocked(queryAll).mockResolvedValue([{
      sid: "sid-1",
      sub: "user-1",
      role: "admin",
      auth_at: 1,
      exp: Math.floor(Date.now() / 1000) + 300,
      revoked_at: null,
    }]);
    expect(await requireAuth(env, requestWith(legacy))).toBeNull();
  });

  it("throws AuthSessionUnavailableError when D1 is unavailable", async () => {
    const header = await createSessionCookie(env, sessionData());
    await expect(requireAuth({ SESSION_HMAC_KEY: env.SESSION_HMAC_KEY } as Env, requestWith(header)))
      .rejects.toBeInstanceOf(AuthSessionUnavailableError);
  });

  it("creates sessions and treats an already-revoked row as a successful revoke", async () => {
    expect(await createAuthSession(env, sessionData())).toBe(true);
    expect(vi.mocked(execute).mock.calls[0][1]).toContain("INSERT INTO auth_sessions");

    vi.mocked(execute).mockClear();
    const run = vi.fn().mockResolvedValue({ success: true, meta: { changes: 0 } });
    const bind = vi.fn().mockReturnValue({ run });
    const prepare = vi.fn().mockReturnValue({ bind });
    const revokeEnv = { ...env, DB: { prepare } } as unknown as Env;

    expect(await revokeAuthSession(revokeEnv, "sid-1")).toBe(true);
    expect(prepare.mock.calls[0][0]).toContain("SET revoked_at = unixepoch()");
    expect(bind).toHaveBeenCalledWith("sid-1");
    expect(vi.mocked(execute).mock.calls).toHaveLength(0);
  });

  it("reports a failed D1 revocation as unavailable", async () => {
    const run = vi.fn().mockResolvedValue({ success: false });
    const bind = vi.fn().mockReturnValue({ run });
    const revokeEnv = {
      ...env,
      DB: { prepare: vi.fn().mockReturnValue({ bind }) },
    } as unknown as Env;

    expect(await revokeAuthSession(revokeEnv, "sid-1")).toBe(false);
  });
});

describe("runtime config", () => {
  it("returns a config error for missing secrets", () => {
    expect(runtimeConfigError({} as Env)).toContain("TURNSTILE_SECRET");
    expect(runtimeConfigError({
      TURNSTILE_SECRET: "x",
      GATE_HMAC_KEY: "x",
      SESSION_HMAC_KEY: "x",
    } as Env)).toBeNull();
  });

  it("renders a no-store 503 config page", () => {
    const resp = configErrorResponse("missing_SESSION_HMAC_KEY");
    expect(resp.status).toBe(503);
    expect(resp.headers.get("Cache-Control")).toBe("no-store");
  });
});

/**
 * requireAdminSession is the shared authorization boundary for all admin
 * endpoints; eight copies previously existed. Verify its 401, 403, and 503
 * rejection behavior and no-store headers here.
 *
 * requireAdminSession uses the module's bound requireAuth and cannot be
 * replaced with spyOn. Issue a real cookie and stub the D1 revocation table to
 * exercise the full validation path.
 */
describe("requireAdminSession", () => {
  async function cookieFor(role: "admin" | "viewer"): Promise<Request> {
    const cookie = await createSessionCookie(env, { ...sessionData(), role });
    return requestWith(cookie.split(";")[0]);
  }

/** requireAuth must confirm the session is still valid in the D1 revocation table. */
  function grantRow(role: "admin" | "viewer"): void {
    vi.mocked(queryAll).mockResolvedValue([
      { sid: "sid-1", sub: "user-1", role, auth_at: 1, exp: 9_999_999_999, revoked_at: null },
    ]);
  }

  it("returns the session for an admin", async () => {
    grantRow("admin");
    const result = await requireAdminSession(env, await cookieFor("admin"));
    expect(result).not.toBeInstanceOf(Response);
    expect((result as { session: { role: string } }).session.role).toBe("admin");
  });

  it("returns 401 with no-store when there is no session", async () => {
    const resp = (await requireAdminSession(env, requestWith(""))) as Response;
    expect(resp.status).toBe(401);
    expect(resp.headers.get("Cache-Control")).toBe("no-store");
    expect((await resp.json() as { error: string }).error).toBe("Not authenticated");
  });

  it("returns 403 with the default message for a non-admin", async () => {
    grantRow("viewer");
    const resp = (await requireAdminSession(env, await cookieFor("viewer"))) as Response;
    expect(resp.status).toBe(403);
    expect(resp.headers.get("Cache-Control")).toBe("no-store");
    expect((await resp.json() as { error: string }).error).toBe(ADMIN_REQUIRED_MESSAGE);
  });

  it("honours a caller-supplied forbidden message", async () => {
    grantRow("viewer");
    const resp = (await requireAdminSession(env, await cookieFor("viewer"), "Administrator permission required")) as Response;
    expect(resp.status).toBe(403);
    expect((await resp.json() as { error: string }).error).toBe("Administrator permission required");
  });

  it("returns 503 when the session store is unavailable", async () => {
    vi.mocked(queryAll).mockRejectedValue(new Error("d1 down"));
    const resp = (await requireAdminSession(env, await cookieFor("admin"))) as Response;
    expect(resp.status).toBe(503);
    expect(resp.headers.get("Cache-Control")).toBe("no-store");
  });
});

/**
 * requireRecentAdminSession: step-up gate for revealing plaintext passwords (tasks/21 T2).
 *
 * Keep the same order as requireAdminSession: authenticate, return 403 for
 * non-admins, then return 401 if recent authentication is required. Verify
 * that viewers still get 403 even with a recent authAt and unauthenticated
 * users still get 401 rather than a reauthentication response.
 */
describe("requireRecentAdminSession", () => {
  const NOW_SECONDS = 1_800_000_000;

  async function cookieWithAge(ageSeconds: number, role: "admin" | "viewer" = "admin"): Promise<Request> {
    const cookie = await createSessionCookie(env, {
      ...sessionData(),
      role,
      authAt: NOW_SECONDS - ageSeconds,
    });
    return requestWith(cookie.split(";")[0]);
  }

  function grantRow(role: "admin" | "viewer"): void {
    vi.mocked(queryAll).mockResolvedValue([
      {
        sid: "sid-1",
        sub: "user-1",
        role,
        auth_at: NOW_SECONDS,
        exp: 9_999_999_999,
        revoked_at: null,
      },
    ]);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_SECONDS * 1000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("allows an admin whose authAt is inside the window", async () => {
    grantRow("admin");
    const result = await requireRecentAdminSession(env, await cookieWithAge(0));
    expect(result).not.toBeInstanceOf(Response);
    expect((result as { session: { sid: string } }).session.sid).toBe("sid-1");
  });

  it("allows an admin exactly at the window boundary (600s)", async () => {
    grantRow("admin");
    const result = await requireRecentAdminSession(env, await cookieWithAge(600));
    expect(result).not.toBeInstanceOf(Response);
  });

  it("returns 401 reauth:true with no-store once the window has passed", async () => {
    grantRow("admin");
    const resp = (await requireRecentAdminSession(env, await cookieWithAge(601))) as Response;
    expect(resp.status).toBe(401);
    expect(resp.headers.get("Cache-Control")).toBe("no-store");
    expect(await resp.json()).toEqual({ error: REAUTH_REQUIRED_MESSAGE, reauth: true });
  });

  it("honours an explicit maxAge override", async () => {
    grantRow("admin");
    const req = await cookieWithAge(120);
    expect(await requireRecentAdminSession(env, req, 60)).toBeInstanceOf(Response);
    expect(await requireRecentAdminSession(env, req, 300)).not.toBeInstanceOf(Response);
  });

  it("keeps 401 for no session and 403 for a fresh viewer (order unchanged)", async () => {
    const anon = (await requireRecentAdminSession(env, requestWith(""))) as Response;
    expect(anon.status).toBe(401);
    expect((await anon.json() as { error: string }).error).toBe("Not authenticated");

    grantRow("viewer");
    const viewer = (await requireRecentAdminSession(env, await cookieWithAge(0, "viewer"))) as Response;
    expect(viewer.status).toBe(403);
    expect((await viewer.json() as { error: string }).error).toBe(ADMIN_REQUIRED_MESSAGE);
  });

  it("returns 503 when the session store is unavailable", async () => {
    vi.mocked(queryAll).mockRejectedValue(new Error("d1 down"));
    const resp = (await requireRecentAdminSession(env, await cookieWithAge(0))) as Response;
    expect(resp.status).toBe(503);
  });

  it("rejects a future authAt before signing a session cookie", async () => {
    for (const age of [-1, -3600]) {
      await expect(cookieWithAge(age)).rejects.toThrow("invalid_session_auth_time");
    }
  });

  it("still allows the exact boundary once the future guard is in place", async () => {
    grantRow("admin");
    const resp = await requireRecentAdminSession(env, await cookieWithAge(600));
    expect(resp).not.toBeInstanceOf(Response);
  });
});
