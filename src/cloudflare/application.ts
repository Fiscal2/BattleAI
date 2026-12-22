import { bodyText } from "./request-body.js";
import { createFetchRouter } from "./router.js";
import { createHash } from "node:crypto";
import { createApp } from "../http/app.js";
import { openD1Store } from "../store/d1.js";
import { AI_MATCH_START_MICROS } from "../store/contract.js";
import { demoCompleter } from "../match/demo.js";
import { checkOpenRouterKey, OPENROUTER_MODEL_LABEL } from "../model/openrouter.js";
import { eventStream } from "./events.js";

const MATCH_EVENTS = /^\/matches\/([0-9a-f-]{36})\/events$/;

function identity(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function serveApplication(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
    // Default matches remain deterministic; AI practice is an explicit server-configured opt-in.
    if (env.DEMO_MODE !== "true") return new Response("Demo deployment configuration is invalid.", { status: 503 });
    const url = new URL(request.url);
    try {
      if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "POST") {
        return new Response("Method not allowed.", { status: 405, headers: { Allow: "GET, HEAD, POST" } });
      }
      if (request.method === "POST") {
        const origin = request.headers.get("origin");
        if ((origin && origin !== url.origin) || request.headers.get("sec-fetch-site") === "cross-site") {
          return new Response("Cross-site submission is not allowed.", { status: 403 });
        }
        const ip = request.headers.get("cf-connecting-ip") ?? "local";
        if (!await env.AUTH.getByName(`ip:${identity(ip)}`).admit("http")) {
          return new Response("Demo request limit reached. Please try again later.", { status: 429, headers: { "Retry-After": "60" } });
        }
      }
      const store = openD1Store(env.DB.withSession("first-primary"),
        id => env.MATCHES.getByName(id).prepare(id));
      const events = MATCH_EVENTS.exec(url.pathname);
      if (events && (request.method === "GET" || request.method === "HEAD")) return eventStream(request, env, ctx, store, events[1]);
      const payload = request.method === "POST" ? await bodyText(request) : undefined;
      // Match the shared route parsers: duplicate form keys use the final value,
      // and JSON authentication must use the same account bucket as form posts.
      let email = "";
      if (payload && (url.pathname === "/register" || url.pathname === "/login")) {
        const contentType = request.headers.get("content-type")?.split(";")[0].trim();
        try {
          const body = contentType === "application/json" ? JSON.parse(payload)
            : contentType === "application/x-www-form-urlencoded" ? Object.fromEntries(new URLSearchParams(payload)) : null;
          if (body && typeof body.email === "string") email = body.email.trim().toLowerCase();
        } catch { /* The shared parser returns the malformed-body response. */ }
      }
      const auth = env.AUTH.getByName(`account:${identity(email)}`);
      if (request.method === "POST" && (url.pathname === "/register" || url.pathname === "/login")) {
        if (!await auth.admit("password")) {
          return new Response("Too many sign-in attempts. Please try again later.", { status: 429, headers: { "Retry-After": "60" } });
        }
      }
      const transport = createFetchRouter();
      createApp({
        store, env: {}, complete: demoCompleter, demoMode: true, logging: false,
        aiPractice: env.OPENROUTER_API_KEY?.trim() ? { model: OPENROUTER_MODEL_LABEL, check: async () => {
          if (!await store.hasAIAllowance(AI_MATCH_START_MICROS)) return "AI practice budget or request limit reached.";
          return checkOpenRouterKey(env.OPENROUTER_API_KEY, fetch, AI_MATCH_START_MICROS);
        } } : undefined,
        secureCookies: url.protocol === "https:", recoverOnStartup: false,
        passwords: { hash: password => auth.hash(password), verify: (hash, password) => auth.verify(hash, password) },
        startMatch: id => env.MATCHES.getByName(id).start(id),
        router: transport.router,
      });
      const forwarded = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        ...(payload === undefined ? {} : { body: payload }),
      });
      const response = await transport.fetch(forwarded);
      const outgoing = new Headers(response.headers);
      outgoing.set("Cache-Control", "private, no-store");
      outgoing.set("Vary", "Cookie");
      outgoing.set("X-Content-Type-Options", "nosniff");
      outgoing.set("Referrer-Policy", "same-origin");
      return new Response(response.body, { status: response.status, headers: outgoing });
    } catch (error) {
      if (error instanceof RangeError) return new Response("Request too large.", { status: 413 });
      console.error(JSON.stringify({ event: "request_failed", path: url.pathname }));
      return new Response("The demo is temporarily unavailable. Please reload to retry.", { status: 503, headers: { "Cache-Control": "no-store" } });
    }
}
