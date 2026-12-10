/**
 * ComiCine - serverless personal website and admin system
 *
 * Copyright (C) 2026-Present ComiCine
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Section 7 additional terms apply when the work is used under GNU AGPL v3.
 * See ADDITIONAL_TERMS.txt.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { archivePreviousDay, catchUpArchives, readArchive, runArchive } from "./index";

const scheduled = worker.scheduled;

/** Record every SQL statement and its bound values so tests can verify that run records are written for the expected job. */
interface SqlCall {
  sql: string;
  values: unknown[];
}

/**
 * D1 stub for archiving: analytics tables return one row, and worker_runs INSERT/UPDATE/SELECT operations use in-memory data.
 *
 * Statements matching `failSql` throw directly to simulate real failures such as an unreadable archive table.
 * guard() throws synchronously in the constructor, so async call sites receive a rejection.
 */
function d1Stub(options: { failSql?: RegExp } = {}) {
  const calls: SqlCall[] = [];
  let nextId = 1;
  let latest: Record<string, unknown> | undefined;
  const prepare = (sql: string) => {
    const call: SqlCall = { sql, values: [] };
    calls.push(call);
    const guard = () => {
      if (options.failSql?.test(sql)) throw new Error("D1 read failed (simulated)");
    };
    const rows = async () => {
      guard();
      if (/FROM worker_runs/.test(sql)) return { results: latest ? [{ ...latest }] : [], success: true };
      return { results: [{ id: 1, status: 302 }], success: true };
    };
    return {
      all: rows,
      bind(...values: unknown[]) {
        call.values = values;
        return {
          all: async () => {
            guard();
            if (/INSERT INTO worker_runs/.test(sql)) return { results: [{ id: nextId++ }], success: true };
            if (/FROM worker_runs/.test(sql)) return { results: latest ? [{ ...latest }] : [], success: true };
            return { results: [{ id: 1, status: 302 }], success: true };
          },
          run: async () => {
            guard();
            if (/UPDATE worker_runs/.test(sql)) {
              const [finished_at, outcome, added, removed, error, dry_run, id] = call.values;
              latest = { id, job: "d1_archive", finished_at, outcome, added, removed, error, dry_run };
            }
            return { success: true };
          },
        };
      },
    };
  };
  return { db: { prepare }, calls };
}

function env(stub = d1Stub()) {
  const put = vi.fn().mockResolvedValue({ key: "ok" });
  return {
    env: {
      DB: stub.db,
      ARCHIVE: { put, head: vi.fn().mockResolvedValue(null) },
      SYNC_TOKEN: "s3cret-token",
    },
    put,
    stub,
  };
}

function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  });
  return { logs, errors };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("d1 archive", () => {
  it("archives the previous UTC day to one gzip object per table", async () => {
    const f = env();
    const counts = await archivePreviousDay(f.env as never, new Date("2026-09-09T00:00:00Z"));
    expect(counts).toEqual({
      visitor_rollups: 1,
      visitors_v2: 1,
      ray_log_v2: 1,
      events: 1,
    });
    expect(f.put).toHaveBeenCalledTimes(5);
    expect(f.put.mock.calls[0][0]).toMatch(/^analytics\/2026_09_08\/versions\/[0-9a-f-]+\/visitor_rollups\.jsonl\.gz$/);
    expect(f.put.mock.calls[0][2]).toEqual({
      httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
    });
  });

  it("retries incomplete days, marks only after all tables, and skips completed days", async () => {
    const objects = new Map<string, unknown>();
    let fail = true;
    const f = env();
    const bucket = {
      head: async (key: string) => objects.has(key) ? { key } : null,
      get: async (key: string) => objects.has(key) ? { body: objects.get(key) } : null,
      put: async (key: string, value: unknown) => {
        if (fail && key.startsWith("analytics/2026_09_08/versions/") && key.endsWith("/events.jsonl.gz")) throw new Error("simulated R2 failure");
        objects.set(key, value);
      },
    };
    const localEnv = { ...f.env, ARCHIVE: bucket };
    const now = new Date("2026-09-09T00:00:00Z");
    await expect(catchUpArchives(localEnv as never, now)).rejects.toThrow("simulated R2 failure");
    expect(objects.has("analytics/2026_09_08/_complete.json")).toBe(false);
    const updates = f.stub.calls.filter((c) => /UPDATE worker_runs/.test(c.sql));
    expect(updates.at(-1)?.values[1]).toBe("failed");
    expect(objects.has("analytics/2026_09_07/_complete.json")).toBe(true);
    expect([...objects.keys()].some((key) => key.includes("2026_09_03"))).toBe(false);
    fail = false;
    await catchUpArchives(localEnv as never, now);
    expect(objects.has("analytics/2026_09_08/_complete.json")).toBe(true);
    const queryCount = f.stub.calls.filter((c) => /FROM (visitor_rollups|visitors_v2|ray_log_v2|events)/.test(c.sql)).length;
    await catchUpArchives(localEnv as never, now);
    expect(f.stub.calls.filter((c) => /FROM (visitor_rollups|visitors_v2|ray_log_v2|events)/.test(c.sql))).toHaveLength(queryCount);
  });

  it("preserves unmarked fixed objects and publishes a new version", async () => {
    const f = env();
    const prefix = "analytics/2026_09_08/";
    const objects = new Map<string, unknown>([[`${prefix}events.jsonl.gz`, "legacy"]]);
    const bucket = {
      head: async (key: string) => objects.has(key) ? { key } : null,
      get: async (key: string) => objects.has(key) ? { body: objects.get(key) } : null,
      put: async (key: string, value: unknown) => { objects.set(key, value); },
    };
    await catchUpArchives({ ...f.env, ARCHIVE: bucket } as never, new Date("2026-09-09T00:00:00Z"));
    const marker = JSON.parse(objects.get(`${prefix}_complete.json`) as string);
    expect(marker.prefix).toMatch(/^analytics\/2026_09_08\/versions\//);
    expect(objects.get(`${prefix}events.jsonl.gz`)).toBe("legacy");
    expect(objects.has(`${marker.prefix}events.jsonl.gz`)).toBe(true);
  });

  it("resumes an interrupted compatibility mirror from its pinned version", async () => {
    const f = env();
    const root = "analytics/2026_09_08/";
    const objects = new Map<string, Uint8Array>();
    let fail = true;
    const bucket = {
      head: async (key: string) => objects.has(key) ? { key } : null,
      get: async (key: string) => objects.has(key) ? { body: new Response(Uint8Array.from(objects.get(key)!).buffer).body! } : null,
      put: async (key: string, value: string | ArrayBuffer | ReadableStream<Uint8Array>, options?: { onlyIf?: Headers }) => {
        if (options?.onlyIf) expect(options.onlyIf.get("If-None-Match")).toBe("*");
        if (options?.onlyIf && objects.has(key)) return null;
        if (fail && key === `${root}events.jsonl.gz`) throw new Error("mirror interrupted");
        objects.set(key, new Uint8Array(await new Response(value).arrayBuffer()));
        return { key };
      },
    };
    const localEnv = { ...f.env, ARCHIVE: bucket };
    const now = new Date("2026-09-09T00:00:00Z");
    await expect(catchUpArchives(localEnv as never, now)).rejects.toThrow("mirror interrupted");
    const owner = JSON.parse(new TextDecoder().decode(objects.get(`${root}_mirror.json`)));
    const firstMarker = JSON.parse(new TextDecoder().decode(objects.get(`${root}_complete.json`)));
    expect(owner.prefix).toBe(firstMarker.prefix);
    await archivePreviousDay(localEnv as never, now);
    expect(JSON.parse(new TextDecoder().decode(objects.get(`${root}_complete.json`))).prefix).not.toBe(owner.prefix);
    fail = false;
    await catchUpArchives(localEnv as never, now);
    for (const name of ["visitor_rollups", "visitors_v2", "ray_log_v2", "events"]) {
      expect(objects.get(`${root}${name}.jsonl.gz`)).toEqual(objects.get(`${owner.prefix}${name}.jsonl.gz`));
    }
  });

  it("records a head failure as the single overall run even when other days succeed", async () => {
    const f = env();
    const bucket = {
      ...f.env.ARCHIVE,
      head: async (key: string) => {
        if (key === "analytics/2026_09_08/_complete.json") throw new Error("head failed");
        return null;
      },
    };
    await expect(catchUpArchives({ ...f.env, ARCHIVE: bucket } as never, new Date("2026-09-09T00:00:00Z"))).rejects.toThrow("head failed");
    expect(f.stub.calls.filter((c) => /INSERT INTO worker_runs/.test(c.sql))).toHaveLength(1);
    const updates = f.stub.calls.filter((c) => /UPDATE worker_runs/.test(c.sql));
    expect(updates).toHaveLength(1);
    expect(updates[0].values[1]).toBe("failed");
  });

  it("reads one pinned version across a concurrent publication and accepts legacy markers", async () => {
    const f = env();
    const root = "analytics/2026_09_08/";
    const objects = new Map<string, string>();
    const body = (value: string) => new Response(value).body!;
    let swap = false;
    const bucket = {
      head: async (key: string) => objects.has(key) ? { key } : null,
      get: async (key: string) => {
        const value = objects.get(key);
        if (key === `${root}_complete.json` && swap) {
          swap = false;
          await archivePreviousDay(localEnv as never, new Date("2026-09-09T00:00:00Z"));
        }
        return value === undefined ? null : { body: body(value) };
      },
      put: async (key: string, value: unknown) => {
        objects.set(key, typeof value === "string" ? value : "table");
      },
    };
    const localEnv = { ...f.env, ARCHIVE: bucket };
    await archivePreviousDay(localEnv as never, new Date("2026-09-09T00:00:00Z"));
    const first = JSON.parse(objects.get(`${root}_complete.json`)!);
    for (const name of ["visitor_rollups", "visitors_v2", "ray_log_v2", "events"]) objects.set(`${first.prefix}${name}.jsonl.gz`, "first");
    swap = true;
    const result = await readArchive(localEnv as never, "2026_09_08");
    expect(JSON.parse(objects.get(`${root}_complete.json`)!).prefix).not.toBe(first.prefix);
    expect(await Promise.all(Object.values(result).map((stream) => new Response(stream).text()))).toEqual(["first", "first", "first", "first"]);
    objects.set(`${root}_complete.json`, JSON.stringify({ day: "2026_09_08", prefix: root }));
    for (const name of Object.keys(result)) objects.set(`${root}${name}.jsonl.gz`, "legacy");
    const legacy = await readArchive(localEnv as never, "2026_09_08");
    expect(await Promise.all(Object.values(legacy).map((stream) => new Response(stream).text()))).toEqual(["legacy", "legacy", "legacy", "legacy"]);
    objects.delete(`${root}events.jsonl.gz`);
    await expect(readArchive(localEnv as never, "2026_09_08")).rejects.toThrow("Missing archive table");
  });

  it("keeps the previous published version when marker publication fails", async () => {
    const f = env();
    const root = "analytics/2026_09_08/";
    const objects = new Map<string, string>();
    let failMarker = false;
    const bucket = {
      head: async (key: string) => objects.has(key) ? { key } : null,
      get: async (key: string) => objects.has(key) ? { body: new Response(objects.get(key)).body! } : null,
      put: async (key: string, value: unknown) => {
        if (failMarker && key === `${root}_complete.json`) throw new Error("marker failed");
        objects.set(key, typeof value === "string" ? value : "table");
      },
    };
    const localEnv = { ...f.env, ARCHIVE: bucket };
    await expect(readArchive(localEnv as never, "2026_09_08")).rejects.toThrow("incomplete");
    await archivePreviousDay(localEnv as never, new Date("2026-09-09T00:00:00Z"));
    const previous = objects.get(`${root}_complete.json`);
    failMarker = true;
    await expect(archivePreviousDay(localEnv as never, new Date("2026-09-09T00:00:00Z"))).rejects.toThrow("marker failed");
    expect(objects.get(`${root}_complete.json`)).toBe(previous);
    expect(Object.keys(await readArchive(localEnv as never, "2026_09_08"))).toHaveLength(4);
  });

  it("writes one worker_runs row with job=d1_archive and outcome=ok", async () => {
    const f = env();
    captureConsole();

    const { counts, runId } = await runArchive(f.env as never, new Date("2026-09-09T00:00:00Z"));

    expect(counts.events).toBe(1);
    expect(runId).toBe(1);
    const insert = f.stub.calls.find((c) => /INSERT INTO worker_runs/.test(c.sql));
    expect(insert).toBeDefined();
    expect(insert!.values).toEqual(["d1_archive", expect.any(Number)]);
    const update = f.stub.calls.find((c) => /UPDATE worker_runs/.test(c.sql));
    expect(update!.values[1]).toBe("ok");
    expect(update!.values[2]).toBe(4);
    // Archiving has no dry-run mode; dry_run must be 0.
    expect(update!.values[5]).toBe(0);
  });

  it("records a failed run and keeps the error text when archiving throws", async () => {
    // Simulate ray_log_v2 being unreadable; this fails mid-archive, closely matching production behavior.
    const f = env(d1Stub({ failSql: /FROM ray_log_v2/ }));
    const { errors } = captureConsole();

    await expect(runArchive(f.env as never, new Date("2026-09-09T00:00:00Z"))).rejects.toThrow(
      /simulated/,
    );

    const update = f.stub.calls.find((c) => /UPDATE worker_runs/.test(c.sql));
    expect(update).toBeDefined();
    expect(update!.values[1]).toBe("failed");
    expect(String(update!.values[4])).toMatch(/simulated/);
    // The failure must also appear in Workers logs as searchable single-line JSON.
    const failedLine = errors.find((l) => l.includes('"outcome":"failed"'));
    expect(failedLine).toBeDefined();
    const parsed = JSON.parse(failedLine!);
    expect(parsed.event).toBe("d1_archive");
    expect(parsed.job).toBe("d1_archive");
    expect(parsed.error).toMatch(/simulated/);
  });

  it("fails open when the run record cannot be written", async () => {
    const { errors } = captureConsole();
    const brokenDb = {
      prepare(sql: string) {
        const boom = async () => {
          if (/worker_runs/.test(sql)) throw new Error("no such table: worker_runs");
          return { results: [{ id: 1, status: 302 }], success: true };
        };
        return {
          all: boom,
          bind: () => ({
            all: boom,
            run: async () => {
              throw new Error("no such table: worker_runs");
            },
          }),
        };
      },
    };
    const put = vi.fn().mockResolvedValue({ key: "ok" });
    const brokenEnv = { DB: brokenDb, ARCHIVE: { put, head: vi.fn().mockResolvedValue(null) }, SYNC_TOKEN: "s3cret-token" };

    // A bookkeeping failure must not break the archive; all four objects should still be written to R2.
    const { counts, runId } = await runArchive(brokenEnv as never, new Date("2026-09-09T00:00:00Z"));
    expect(runId).toBeNull();
    expect(counts).toEqual({ visitor_rollups: 1, visitors_v2: 1, ray_log_v2: 1, events: 1 });
    expect(put).toHaveBeenCalledTimes(5);
    expect(errors.some((l) => l.includes("worker_run_store_error"))).toBe(true);
  });

  it("the scheduled handler records and logs a failure instead of swallowing it", async () => {
    const f = env(d1Stub({ failSql: /FROM events/ }));
    const { errors } = captureConsole();
    const waited: Promise<unknown>[] = [];

    await scheduled({}, f.env as never, { waitUntil: (p) => waited.push(p) });

    expect(
      f.stub.calls.some((c) => /UPDATE worker_runs/.test(c.sql) && c.values[1] === "failed"),
    ).toBe(true);
    expect(errors.some((l) => l.includes('"outcome":"failed"'))).toBe(true);
    expect(waited).toHaveLength(1);
    // scheduled's final log row must include stage="scheduled". Otherwise, reverting the catch to
    // silently swallowing errors would leave the runArchive log intact and this test would miss the regression.
    const scheduledLine = errors
      .map((l) => JSON.parse(l))
      .find((line) => line.stage === "scheduled");
    expect(scheduledLine).toMatchObject({ event: "d1_archive", job: "d1_archive", outcome: "failed" });
    expect(scheduledLine.error).toMatch(/simulated/);
  });
});

describe("d1 archive health endpoint", () => {
  const healthReq = (auth?: string) =>
    new Request("https://comicine-d1-archive.comicine.workers.dev/?health=1", {
      headers: auth ? { Authorization: auth } : {},
    });

  it("authenticates and streams all tables from the marker's single version", async () => {
    const f = env();
    const root = "analytics/2026_09_08/";
    const first = `${root}versions/11111111-1111-4111-8111-111111111111/`;
    const second = `${root}versions/22222222-2222-4222-8222-222222222222/`;
    const names = ["visitor_rollups", "visitors_v2", "ray_log_v2", "events"];
    const objects = new Map<string, string>(names.flatMap((name) => [[`${first}${name}.jsonl.gz`, `first-${name}`], [`${second}${name}.jsonl.gz`, `second-${name}`]]));
    objects.set(`${root}_complete.json`, JSON.stringify({ day: "2026_09_08", prefix: first }));
    const get = vi.fn(async (key: string) => {
      const value = objects.get(key);
      if (key === `${root}_complete.json`) objects.set(key, JSON.stringify({ day: "2026_09_08", prefix: second }));
      return value === undefined ? null : { body: new Response(value).body! };
    });
    const localEnv = { ...f.env, ARCHIVE: { ...f.env.ARCHIVE, get } };
    const url = "https://comicine-d1-archive.comicine.workers.dev/archive/2026_09_08";
    expect((await worker.fetch(new Request(url), localEnv as never)).status).toBe(401);
    expect(get).not.toHaveBeenCalled();
    const response = await worker.fetch(new Request(url, { headers: { Authorization: "Bearer s3cret-token" } }), localEnv as never);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/^multipart\/mixed; boundary=/);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.text();
    for (const name of names) {
      expect(body).toContain(`filename="${name}.jsonl.gz"`);
      expect(body).toContain(`first-${name}`);
      expect(body).not.toContain(`second-${name}`);
    }
    expect(get.mock.calls.filter(([key]) => key === `${root}_complete.json`)).toHaveLength(1);
  });

  it("rejects unauthenticated callers with 401", async () => {
    const f = env();
    const resp = await worker.fetch(healthReq(), f.env as never);
    expect(resp.status).toBe(401);
    expect(await resp.json()).toEqual({ ok: false, error: "unauthorized" });
  });

  it("fails closed when SYNC_TOKEN is not configured", async () => {
    const f = env();
    const noSecret = { ...f.env, SYNC_TOKEN: "" };
    const resp = await worker.fetch(healthReq("Bearer anything"), noSecret as never);
    expect(resp.status).toBe(401);
  });

  it("returns ok + lastRun for an authorized caller without archiving", async () => {
    const f = env();
    captureConsole();
    await runArchive(f.env as never, new Date("2026-09-09T00:00:00Z"));
    f.put.mockClear();

    const resp = await worker.fetch(healthReq("Bearer s3cret-token"), f.env as never);

    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body.ok).toBe(true);
    expect(body.job).toBe("d1_archive");
    expect(body.lastRun).toMatchObject({ job: "d1_archive", outcome: "ok" });
    // The health endpoint only reports status and must never trigger an archive or write to R2.
    expect(f.put).not.toHaveBeenCalled();
  });
});
