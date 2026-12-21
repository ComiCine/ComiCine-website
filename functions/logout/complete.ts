/**
 * ComiCine - serverless personal website and admin system
 *
 * Copyright (C) 2026-Present ComiCine
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Section 7 additional terms apply when the work is used under GNU AGPL v3.
 * See ADDITIONAL_TERMS.txt.
 */

import { IDENTITY_HOSTS } from "../_lib/config";
import { safeNextUrl } from "../_lib/routing";
import type { Env } from "../_lib/env";

export const onRequestGet: PagesFunction<Env> = async ({ request }) => {
  const url = new URL(request.url);
  if (!IDENTITY_HOSTS.has(url.hostname)) return new Response("Not Found", { status: 404 });
  return new Response(null, {
    status: 302,
    headers: { Location: safeNextUrl(url.searchParams.get("next")), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
};
