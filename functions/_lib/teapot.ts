/**
 * ComiCine - serverless personal website and admin system
 *
 * Copyright (C) 2026-Present ComiCine
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Section 7 additional terms apply when the work is used under GNU AGPL v3.
 * See ADDITIONAL_TERMS.txt.
 */

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>418 I'm a teapot | ComiCine</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#fff;color:#333;font:15px/1.6 Arial,sans-serif}main{max-width:700px;margin:12vh auto;padding:28px}a{color:inherit;text-decoration:none}.brand img{display:block;width:140px;height:auto}h1{font-size:20px;margin:48px 0 18px;font-weight:400}h1 strong{font-weight:700}p{margin:0;color:#666}.scene{margin-top:35px;width:min(100%,340px)}@media(max-width:480px){main{margin:5vh auto;padding:24px}h1{margin-top:38px}}
</style></head><body><main><a class="brand" href="https://comicine.com/"><img src="https://comicine.com/static/icons/comicine-xtext.svg" alt="ComiCine"></a>
<h1><strong>418.</strong> I'm a teapot.</h1><p>This teapot can't brew coffee. How about a cup of tea instead?</p>
<svg class="scene" viewBox="0 0 340 210" role="img" aria-label="A teapot pouring tea into a cup" xmlns="http://www.w3.org/2000/svg"><path d="M38 180h268" stroke="#d8dcdb" stroke-width="3" stroke-linecap="round"/><path d="M89 81c-23-9-37-3-36 16 1 13 12 22 32 23" fill="none" stroke="#537b78" stroke-width="9" stroke-linecap="round"/><path d="M166 91c14 0 27-7 31-22-1 22-8 37-28 43" fill="#7ea9a2" stroke="#537b78" stroke-width="4" stroke-linejoin="round"/><path d="M79 79h97l-6 63c-2 19-16 29-42 29s-40-10-43-29z" fill="#a6ccc2" stroke="#537b78" stroke-width="4"/><path d="M87 77c6-13 20-20 39-20s33 7 40 20z" fill="#c6e1d8" stroke="#537b78" stroke-width="4"/><circle cx="126" cy="53" r="7" fill="#537b78"/><path d="M204 88c8 19 16 32 29 41" fill="none" stroke="#cfa56a" stroke-width="4" stroke-linecap="round" stroke-dasharray="3 8"/><path d="M221 140h53l-5 22c-2 10-8 15-20 15s-18-5-21-15z" fill="#f2e3ce" stroke="#9b8265" stroke-width="3"/><path d="M273 145c15-3 17 13 1 14" fill="none" stroke="#9b8265" stroke-width="3"/><path d="M217 179h65" stroke="#9b8265" stroke-width="3" stroke-linecap="round"/></svg></main></body></html>`;

export function teapotResponse(request: Request): Response {
  return new Response(request.method === "HEAD" ? null : HTML, {
    status: 418,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
  });
}
