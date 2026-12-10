/**
 * ComiCine - serverless personal website and admin system
 *
 * Copyright (C) 2026-Present ComiCine
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Section 7 additional terms apply when the work is used under GNU AGPL v3.
 * See ADDITIONAL_TERMS.txt.
 */

import { describe, expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

describe("R2 conditional mirror writes", () => {
  it("does not replace an existing object", async () => {
    const runtime = new Miniflare(convertV4MiniflareOptions({
      modules: true,
      compatibilityDate: "2026-01-01",
      r2Buckets: ["BUCKET"],
      script: `export default { async fetch(request, env) {
        await env.BUCKET.put("mirror", "original");
        const result = await env.BUCKET.put("mirror", "replacement", {
          onlyIf: new Headers({ "If-None-Match": "*" }),
        });
        const object = await env.BUCKET.get("mirror");
        return Response.json({ result, value: await object.text() });
      } }`,
    }));
    try {
      const response = await runtime.dispatchFetch("http://localhost/");
      expect(await response.json()).toEqual({ result: null, value: "original" });
    } finally {
      await runtime.dispose();
    }
  });
});
