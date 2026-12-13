import { createHash } from "node:crypto";
import { accessPage } from "../http/access-page.js";
import { accessCookie, accessDestination } from "./access.js";
import { bodyText } from "./request-body.js";

export async function serveAccess(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin" });
  if (request.method === "GET" || request.method === "HEAD") {
    return new Response(request.method === "HEAD" ? null : accessPage(accessDestination(url.searchParams.get("next"))), { headers });
  }
  if (request.method !== "POST") return new Response("Method not allowed.", { status: 405 });
  if ((request.headers.get("origin") && request.headers.get("origin") !== url.origin) || request.headers.get("sec-fetch-site") === "cross-site") {
    return new Response("Cross-site submission is not allowed.", { status: 403 });
  }
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  const auth = env.AUTH.getByName(`gate:${createHash("sha256").update(ip).digest("hex")}`);
  if (!await auth.admit("password")) {
    headers.set("Retry-After", "60");
    return new Response(accessPage("/", "Too many attempts. Please try again later."), { status: 429, headers });
  }
  let body: URLSearchParams;
  try { body = new URLSearchParams(await bodyText(request)); }
  catch { return new Response("Request too large.", { status: 413 }); }
  const next = accessDestination(body.get("next"));
  const password = body.get("password") ?? "";
  if (!password || password.length > 1024 || !await auth.verify(env.SITE_PASSWORD_HASH, password)) {
    return new Response(accessPage(next, "The access password is incorrect."), { status: 401, headers });
  }
  headers.set("Set-Cookie", accessCookie(env.SITE_SESSION_SECRET, env.SITE_PASSWORD_HASH, url.protocol === "https:"));
  headers.set("Location", next);
  return new Response(null, { status: 303, headers });
}
