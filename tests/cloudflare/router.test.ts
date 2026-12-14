import { afterEach, describe, expect, it } from "vitest";
import { createFetchRouter } from "../../src/cloudflare/router.js";
import { createApp } from "../../src/http/app.js";
import { openStore } from "../../src/store/db.js";
import { demoCompleter } from "../../src/match/demo.js";

describe("Worker Fetch transport uses the shared application contracts", () => {
  const stores: ReturnType<typeof openStore>[] = [];
  afterEach(() => { for (const store of stores.splice(0)) store.close(); });
  function app() {
    const store = openStore(":memory:");
    stores.push(store);
    const transport = createFetchRouter();
    createApp({ store, env: {}, complete: demoCompleter, demoMode: true, logging: false,
      recoverOnStartup: false, secureCookies: true, router: transport.router,
      passwords: { hash: async value => `test:${value}`, verify: async (hash, value) => hash === `test:${value}` },
      startMatch: async () => {},
    });
    return { store, fetch: transport.fetch };
  }
  function post(path: string, body: string, headers: Record<string, string> = {}) {
    return new Request(`https://demo.example${path}`, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", ...headers } });
  }
  it("registers, sets a protected cookie, loads an agent and prevents foreign-origin writes", async () => {
    const { store, fetch } = app();
    const created = await fetch(post("/register", "email=fetch%40example.test&displayName=Fetch&password=test-password"));
    expect(created.status).toBe(303);
    expect(created.headers.get("location")).toBe("/agent");
    expect(created.headers.get("set-cookie")).toContain("Secure");
    const cookie = created.headers.get("set-cookie")!;
    const editor = await fetch(new Request("https://demo.example/agent", { headers: { cookie } }));
    expect(editor.status).toBe(200);
    expect(await editor.text()).toContain("Demo mode");
    const denied = await fetch(post("/agent", "persona=intruder", { cookie, origin: "https://evil.example" }));
    expect(denied.status).toBe(403);
    expect(store.getAgent(store.coachByEmail("fetch@example.test")!.id).persona).toBe("");
  });
  it("handles malformed JSON, unsupported content, body limits and missing routes", async () => {
    const { fetch } = app();
    expect((await fetch(post("/register", "{", { "content-type": "application/json" }))).status).toBe(400);
    expect((await fetch(post("/register", "plain", { "content-type": "text/plain" }))).status).toBe(415);
    expect((await fetch(post("/register", "x".repeat(65537)))).status).toBe(413);
    expect((await fetch(new Request("https://demo.example/missing"))).status).toBe(404);
    expect((await fetch(new Request("https://demo.example/agent/versions/%ZZ"))).status).toBe(400);
    expect((await fetch(new Request("https://demo.example/rankings?page=1&page=2"))).status).toBe(400);
  });
  it("keeps independent request cookies and HEAD responses isolated", async () => {
    const first = app();
    const second = app();
    const one = await first.fetch(post("/register", "email=one%40example.test&displayName=First&password=test-password"));
    const cookie = one.headers.get("set-cookie")!;
    const [authorized, denied, head] = await Promise.all([
      first.fetch(new Request("https://demo.example/agent", { headers: { cookie } })),
      second.fetch(new Request("https://demo.example/agent", { headers: { cookie } })),
      first.fetch(new Request("https://demo.example/login", { method: "HEAD" })),
    ]);
    expect(authorized.status).toBe(200);
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toBe("/login");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});
