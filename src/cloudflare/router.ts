import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

type Handler = (request: FastifyRequest, reply: FastifyReply) => unknown;
type Hook = (request: FastifyRequest, reply: FastifyReply, payload?: unknown) => unknown;
type Parser = (request: FastifyRequest, body: string, done: (error: Error | null, value?: unknown) => void) => void;

/** Fetch transport for the shared route registration surface. No runtime code generation.
 * Node uses Fastify; Workers handle SSE separately and register the same HTML/API handlers.
 */
export function createFetchRouter() {
  const routes: Array<{ method: string; path: string; parts: string[]; handler: Handler }> = [];
  const hooks = new Map<string, Hook[]>();
  const parsers = new Map<string, Parser>();
  let errorHandler: ((error: Error & { statusCode?: number }, request: FastifyRequest, reply: FastifyReply) => unknown) | undefined;
  const router = {
    get(path: string, handler: Handler) { routes.push({ method: "GET", path, parts: path.split("/"), handler }); },
    post(path: string, handler: Handler) { routes.push({ method: "POST", path, parts: path.split("/"), handler }); },
    addHook(name: string, hook: Hook) { hooks.set(name, [...(hooks.get(name) ?? []), hook]); },
    removeContentTypeParser(name: string) { parsers.delete(name); },
    addContentTypeParser(name: string, _options: unknown, parser: Parser) { parsers.set(name, parser); },
    setErrorHandler(handler: typeof errorHandler) { errorHandler = handler; },
    log: { error(data: unknown, message: string) { console.error(JSON.stringify({ data, message })); } },
  };
  return {
    // The registration API above is deliberately bounded to the methods used by
    // createApp; this is not a replacement implementation of Fastify's public API.
    router: router as unknown as FastifyInstance,
    async fetch(input: Request): Promise<Response> {
      const url = new URL(input.url);
      const pathParts = url.pathname.split("/");
      const route = routes.find(route => route.method === (input.method === "HEAD" ? "GET" : input.method)
        && route.parts.length === pathParts.length
        && route.parts.every((part, i) => part.startsWith(":") || part === pathParts[i]));
      if (!route) return new Response("Not found.", { status: 404 });
      let status = 200;
      let sent = false;
      let payload: unknown;
      const headers = new Headers();
      const reply = {
        code(value: number) { status = value; return reply; },
        header(name: string, value: string) { headers.set(name, value); return reply; },
        getHeader(name: string) { return headers.get(name) ?? undefined; },
        type(value: string) { headers.set("Content-Type", value); return reply; },
        send(value?: unknown) { payload = value; sent = true; return reply; },
        redirect(location: string, code = 302) { status = code; headers.set("Location", location); return reply.send(); },
        hijack() { throw new Error("Streaming routes must use the Worker event transport."); },
      };
      const query: Record<string, string | string[]> = {};
      for (const key of new Set(url.searchParams.keys())) {
        const values = url.searchParams.getAll(key);
        query[key] = values.length === 1 ? values[0] : values;
      }
      const request = {
        method: input.method, headers: Object.fromEntries(input.headers), protocol: url.protocol.slice(0, -1),
        host: url.host, query, params: {}, body: undefined as unknown, routeOptions: { url: route.path },
      };
      const req = request as unknown as FastifyRequest;
      const res = reply as unknown as FastifyReply;
      try {
        request.params = Object.fromEntries(route.parts.flatMap((part, i) => part.startsWith(":") ? [[part.slice(1), decodeURIComponent(pathParts[i])]] : []));
        for (const hook of hooks.get("onReady") ?? []) await hook(req, res);
        for (const hook of hooks.get("onRequest") ?? []) { await hook(req, res); if (sent) break; }
        if (!sent && input.method === "POST") {
          const text = await input.text();
          if (new TextEncoder().encode(text).length > 65536) throw Object.assign(new Error("Request too large."), { statusCode: 413 });
          const contentType = input.headers.get("content-type")?.split(";")[0].trim() ?? "";
          const parser = parsers.get(contentType);
          if (!parser && text) throw Object.assign(new Error("Unsupported content type."), { statusCode: 415 });
          if (parser) {
            request.body = await new Promise((resolve, reject) => parser(req, text, (error, result) => error ? reject(Object.assign(error, { statusCode: 400 })) : resolve(result)));
          } else request.body = {};
        }
        if (!sent) {
          const result = await route.handler(req, res);
          if (!sent && result !== res && result !== reply) reply.send(result);
        }
      } catch (error) {
        if (error instanceof URIError) Object.assign(error, { statusCode: 400 });
        if (errorHandler) await errorHandler(error instanceof Error ? error : new Error("Request failed."), req, res);
        else { status = 500; payload = "Unable to complete request."; }
      }
      for (const hook of hooks.get("onSend") ?? []) {
        const result = await hook(req, res, payload);
        if (result !== undefined) payload = result;
      }
      if (payload !== undefined && typeof payload !== "string") {
        if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json; charset=utf-8");
        payload = JSON.stringify(payload);
      }
      return new Response(input.method === "HEAD" || payload === undefined ? null : String(payload), { status, headers });
    },
  };
}
