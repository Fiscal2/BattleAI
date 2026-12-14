import { createHash } from "node:crypto";
import { hasAccess } from "./access.js";
export { MatchCoordinator } from "./match-coordinator.js";
export { DemoSession } from "./authenticator.js";

const aliases: Record<string, string> = {
  "geist-400.woff2": "geist-latin-400-normal.woff2",
  "geist-500.woff2": "geist-latin-500-normal.woff2",
  "geist-600.woff2": "geist-latin-600-normal.woff2",
  "geist-700.woff2": "geist-latin-700-normal.woff2",
  "geist-mono-400.woff2": "geist-mono-latin-400-normal.woff2",
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (env.DEMO_MODE !== "true") return new Response("Demo configuration is invalid.", { status: 503 });
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ status: "ok", mode: "deterministic-demo" });
    if (url.pathname === "/app.css" || url.pathname === "/client.js" || url.pathname === "/theme.js" || url.pathname === "/select.js" || url.pathname.startsWith("/fonts/")) {
      const alias = aliases[url.pathname.slice("/fonts/".length)];
      if (url.pathname.startsWith("/fonts/") && alias) url.pathname = `/fonts/${alias}`;
      return env.ASSETS.fetch(new Request(url, request));
    }
    if (!env.SITE_PASSWORD_HASH || !env.SITE_SESSION_SECRET) {
      return new Response("Private demo access is not configured.", { status: 503, headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname !== "/site-access" && !hasAccess(request.headers.get("cookie"), env.SITE_SESSION_SECRET, env.SITE_PASSWORD_HASH)) {
      const destination = `/site-access?next=${encodeURIComponent(url.pathname + url.search)}`;
      return new Response(null, { status: 303, headers: { Location: destination, "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } });
    }
    // Rendering/replay/password work runs within a per-session DO's CPU budget,
    // leaving only routing in the Free Worker's 10 ms request budget.
    const cookie = request.headers.get("cookie")?.split(";").map(v => v.trim()).find(v => v.startsWith("session="));
    const identity = cookie ?? request.headers.get("cf-connecting-ip") ?? "local";
    const key = createHash("sha256").update(identity).digest("hex");
    return env.AUTH.getByName(`session:${key}`).fetch(request);
  },
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    // Durable reconciliation closes the D1 activation -> DO scheduling gap even
    // when every browser is closed. Admission limits bound this to 20 matches.
    const result = await env.DB.prepare("SELECT id FROM matches WHERE status = 'active' LIMIT 20").all<{ id: string }>();
    await Promise.all(result.results.map(({ id }) => env.MATCHES.getByName(id).start(id)));
  },
} satisfies ExportedHandler<Env>;
