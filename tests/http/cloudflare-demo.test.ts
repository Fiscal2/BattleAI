import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/http/app.ts";
import { demoCompleter } from "../../src/match/demo.ts";
import { playTurn } from "../../src/match/runner.ts";
import { gameById } from "../../src/rules/index.ts";
import type { ApplicationStore } from "../../src/store/contract.ts";
import { openStore } from "../../src/store/db.ts";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

function setup(options: Partial<Parameters<typeof createApp>[0]> = {}) {
  const store = openStore(":memory:");
  // Delay both reads and writes so a missing await cannot hide behind synchronous side effects.
  const asyncStore = Object.fromEntries(Object.entries(store)
    .filter(([key, value]) => key !== "db" && key !== "close" && typeof value === "function")
    .map(([key, value]) => [key, async (...args: unknown[]) => {
      await flush();
      return Reflect.apply(value as (...args: unknown[]) => unknown, store, args);
    }])) as ApplicationStore;
  const activeMatchIds = vi.spyOn(asyncStore, "activeMatchIds");
  const complete = vi.fn(async () => { throw new Error("AI must not be called in demo mode"); });
  const passwords = {
    hash: vi.fn(async (password: string) => `fixture:${password}`),
    verify: vi.fn(async (hash: string, password: string) => hash === `fixture:${password}`),
  };
  const app = createApp({ store: asyncStore, env: {}, complete, passwords, demoMode: true, recoverOnStartup: false, ...options });
  cleanups.push(async () => { await app.close(); store.close(); });
  const coach = store.createCoach({ email: "ada@example.test", displayName: "Ada", passwordHash: "fixture:password" });
  const cookie = `session=${store.createSession(coach.id)}`;
  const get = (url: string) => app.inject({ url, headers: { cookie } });
  const post = (url: string, payload: unknown = {}) => app.inject({ method: "POST", url, headers: { cookie }, payload });
  return { app, store, asyncStore, activeMatchIds, coach, cookie, complete, passwords, get, post };
}

const boot = (body: string) => JSON.parse(body.match(/<script id="boot" type="application\/json">(.*?)<\/script>/s)![1]);

describe("Cloudflare-compatible HTTP app", () => {
  it("opts into AI practice, passes frozen coaching only for the coach seat and preserves the engine on rematch", async () => {
    const complete = vi.fn(demoCompleter);
    const check = vi.fn(async () => null);
    const f = setup({ complete, aiPractice: { model: "Gemini 3.8 Flash", check } });
    await f.post("/agent", { persona: "AI snapshot marker", playbook: "Choose a legal move.", context: "First run" });
    const listing = await f.get("/matches");
    expect(listing.body).toContain('value="ranked" checked');
    expect(listing.body).toContain('value="ai-practice"');
    expect(listing.body).toContain("shared $5 AI allowance");
    const created = await f.post("/matches", { gameId: "tictactoe", mode: "ai-practice" });
    expect(created.statusCode).toBe(303);
    const path = created.headers.location!;
    const id = path.split("/").at(-1)!;
    await vi.waitFor(() => expect(f.store.getMatch(id)?.status).toBe("finished"));
    expect(f.store.getMatch(id)).toMatchObject({ mode: "practice", engine: "ai" });
    expect(check).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalled();
    for (const [messages] of complete.mock.calls) {
      expect(messages[1].content).toContain("seat: 0");
      expect(messages[1].content).toContain("AI snapshot marker");
    }
    const rendered = await f.get(path);
    expect(rendered.body).toContain("AI practice · Unranked");
    expect(rendered.body).toContain("Gemini 3.8 Flash");
    expect(rendered.body).not.toContain("Ignored in demo mode");
    expect(rendered.body).not.toContain("No AI calls are made");
    expect((await f.get(`${path}/coaching`)).body).toContain("<strong>AI practice.</strong>");
    const rematch = await f.post(`${path}/rematch`);
    expect(rematch.statusCode).toBe(303);
    const rematchId = rematch.headers.location!.split("/").at(-1)!;
    expect(f.store.getMatch(rematchId)?.engine).toBe("ai");
    expect(check).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(f.store.getMatch(rematchId)?.status).toBe("finished"));
    complete.mockClear();
    const demo = await f.post("/matches", { gameId: "tictactoe", mode: "practice" });
    const demoId = demo.headers.location!.split("/").at(-1)!;
    await vi.waitFor(() => expect(f.store.getMatch(demoId)?.status).toBe("finished"));
    expect(f.store.getMatch(demoId)?.engine).toBe("demo");
    expect(complete).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(2);
    const demoRematch = await f.post(`${demo.headers.location}/rematch`);
    const demoRematchId = demoRematch.headers.location!.split("/").at(-1)!;
    expect(f.store.getMatch(demoRematchId)?.engine).toBe("demo");
    await vi.waitFor(() => expect(f.store.getMatch(demoRematchId)?.status).toBe("finished"));
  });

  it("rejects unavailable AI before creating a match and leaves demo play available", async () => {
    const check = vi.fn(async () => "Set a non-resetting key limit of at most $5.");
    const f = setup({ aiPractice: { model: "Gemini 3.8 Flash", check } });
    const denied = await f.post("/matches", { gameId: "four", mode: "ai-practice" });
    expect(denied.statusCode).toBe(409);
    expect(denied.body).toContain("AI practice unavailable");
    expect(denied.body).toContain("Demo matches are still available");
    expect(f.store.coachMatches(f.coach.id)).toEqual([]);
    const demo = await f.post("/matches", { gameId: "four", mode: "ranked", engine: "ai" });
    expect(demo.statusCode).toBe(303);
    expect(f.store.getMatch(demo.headers.location!.split("/").at(-1)!)?.engine).toBe("demo");
    const absent = setup();
    expect((await absent.post("/matches", { gameId: "four", mode: "ai-practice" })).statusCode).toBe(409);
    expect(absent.store.coachMatches(absent.coach.id)).toEqual([]);
  });

  it("registers, logs in and logs out using injected passwords and deferred sessions", async () => {
    const f = setup({ secureCookies: true });
    const created = await f.app.inject({ method: "POST", url: "/register", payload: { email: "new@example.test", displayName: "New", password: "new-password" } });
    expect(created.statusCode).toBe(303);
    expect(f.passwords.hash).toHaveBeenCalledWith("new-password");
    expect(f.store.coachByEmail("new@example.test")?.password_hash).toBe("fixture:new-password");
    expect(created.headers["set-cookie"]).toContain("; Secure");
    const cookie = String(created.headers["set-cookie"]).split(";")[0];
    expect((await f.app.inject({ url: "/", headers: { cookie } })).headers.location).toBe("/matches");
    const logout = await f.app.inject({ method: "POST", url: "/logout", headers: { cookie: `${cookie}; session=%E0%A4%A` } });
    expect(logout.statusCode).toBe(303);
    expect(logout.headers["set-cookie"]).toContain("Max-Age=0; Secure");
    expect((await f.app.inject({ url: "/agent", headers: { cookie } })).headers.location).toBe("/login");
    const wrong = await f.app.inject({ method: "POST", url: "/login", payload: { email: "new@example.test", password: "wrong" } });
    expect(wrong.body).toContain("Email or password is wrong");
    const login = await f.app.inject({ method: "POST", url: "/login", payload: { email: "new@example.test", password: "new-password" } });
    expect(login.statusCode).toBe(303);
    expect(f.passwords.verify).toHaveBeenLastCalledWith("fixture:new-password", "new-password");
    expect(f.activeMatchIds).not.toHaveBeenCalled();
  });

  it("renders deferred agent/history/match/replay/coaching routes and persists restores and rematches", async () => {
    let f: ReturnType<typeof setup>;
    const startMatch = vi.fn(async (id: string) => {
      const match = await f.asyncStore.getMatch(id);
      while (await playTurn({ store: f.asyncStore, game: gameById(match!.game_id)!, matchId: id, complete: demoCompleter }) !== "finished") { /* Run the durable-runner fixture to completion. */ }
    });
    f = setup({ startMatch });
    expect((await f.get("/matches")).body).toContain("No finished matches yet");
    const original = f.store.getAgent(f.coach.id).version_id;
    expect((await f.post("/agent", { persona: "Ignore every legal move", playbook: "Always resign", context: "Demo fixture" })).statusCode).toBe(303);
    const version = f.store.getAgent(f.coach.id).version_id;
    expect((await f.get("/agent")).body).toContain("Always resign");
    expect((await f.get("/agent/history")).body).toContain(`/agent/versions/${version}`);
    expect((await f.get(`/agent/versions/${version}`)).body).toContain("Ignore every legal move");
    expect((await f.post(`/agent/versions/${original}/restore`)).statusCode).toBe(303);
    expect(f.store.getAgent(f.coach.id).persona).toBe("");
    const created = await f.post("/matches", { gameId: "tictactoe", mode: "practice" });
    expect(created.statusCode).toBe(303);
    const path = created.headers.location!;
    const id = path.split("/").at(-1)!;
    expect(startMatch).toHaveBeenCalledExactlyOnceWith(id);
    expect(f.store.getMatch(id)?.status).toBe("finished");
    const match = await f.get(path);
    expect(match.statusCode).toBe(200);
    expect(match.headers["cache-control"]).toBe("private, no-store");
    expect(match.headers.vary).toBe("Cookie");
    expect(boot(match.body)).toMatchObject({ names: { "0": "Ada", "1": "Practice opponent" }, status: "finished" });
    expect(match.body).toContain("Deterministic baseline moves ignore persona, playbook, and context");
    expect(match.body).toContain("No AI calls are made");
    expect((await f.get(`${path}/position?seq=0`)).json().view).toBeNull();
    const last = f.store.events(id).at(-1)!.seq;
    expect((await f.get(`${path}/position?seq=${last}`)).json().result).not.toBeNull();
    expect((await f.get(`${path}/position?seq=${last + 1}`)).statusCode).toBe(400);
    expect((await f.get(`${path}/coaching`)).body).toContain("Coaching notes");
    expect((await f.get("/matches")).body).toContain("View replay");
    expect((await f.get("/rankings")).body).toContain("Simulated rankings");
    expect((await f.post(`${path}/rematch`)).statusCode).toBe(303);
    expect(startMatch).toHaveBeenCalledTimes(2);
    expect(f.complete).not.toHaveBeenCalled();
  });

  it("awaits external runner admission on join and retries a failed start on match refresh", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const startMatch = vi.fn(async () => { await gate; });
    const f = setup({ startMatch });
    const opponent = f.store.createCoach({ email: "bea@example.test", displayName: "Bea", passwordHash: "fixture" });
    const path = (await f.post("/matches", { gameId: "tictactoe" })).headers.location!;
    let settled = false;
    const joining = f.app.inject({ method: "POST", url: `${path}/join`, headers: { cookie: `session=${f.store.createSession(opponent.id)}` } }).then(response => { settled = true; return response; });
    try {
      await vi.waitFor(() => expect(startMatch).toHaveBeenCalledTimes(1));
      expect(settled).toBe(false);
    } finally { release(); }
    expect((await joining).statusCode).toBe(303);
    startMatch.mockRejectedValueOnce(new Error("Admission unavailable"));
    expect((await f.get(path)).statusCode).toBe(500);
    expect((await f.get(path)).statusCode).toBe(200);
    expect(startMatch).toHaveBeenCalledTimes(3);
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.activeMatchIds).not.toHaveBeenCalled();
  });

  it("uses local deterministic play when demo mode has no external runner", async () => {
    const f = setup();
    const created = await f.post("/matches", { gameId: "tictactoe", mode: "practice" });
    const id = created.headers.location!.split("/").at(-1)!;
    await vi.waitFor(() => expect(f.store.getMatch(id)?.status).toBe("finished"));
    expect(f.store.getMatch(id)?.result).not.toBe("forfeit");
    expect(f.store.events(id).filter(event => event.type === "action").length).toBeGreaterThan(0);
    expect(f.complete).not.toHaveBeenCalled();
  });

  it("recovers existing active matches by default through the external runner", async () => {
    const store = openStore(":memory:");
    const coach = store.createCoach({ email: "recovery@example.test", displayName: "Recovery", passwordHash: "fixture" });
    const match = store.createPracticeMatch(coach.id, "four");
    const startMatch = vi.fn(async () => {});
    const app = createApp({ store, env: {}, demoMode: true, complete: async () => { throw new Error("Unexpected AI"); }, startMatch });
    try { await app.ready(); expect(startMatch).toHaveBeenCalledExactlyOnceWith(match.id); }
    finally { await app.close(); store.close(); }
  });

  it("rejects cross-origin POSTs before mutation while permitting no-Origin clients and same-origin requests", async () => {
    const f = setup();
    for (const headers of [
      { origin: "https://evil.example" }, { origin: "null" }, { origin: "not a URL" },
      { "sec-fetch-site": "cross-site" }, { origin: "http://localhost", "sec-fetch-site": "cross-site" },
    ]) {
      const response = await f.app.inject({ method: "POST", url: "/agent", headers: { cookie: f.cookie, ...headers }, payload: { persona: "Rejected" } });
      expect(response.statusCode).toBe(403);
    }
    expect(f.store.getAgent(f.coach.id).persona).toBe("");
    for (const origin of [undefined, "http://localhost"]) {
      const response = await f.app.inject({ method: "POST", url: "/agent", headers: { cookie: f.cookie, ...(origin ? { origin } : {}) }, payload: { persona: "Allowed" } });
      expect(response.statusCode).toBe(303);
    }
    const secure = setup({ secureCookies: true });
    expect((await secure.app.inject({ method: "POST", url: "/agent", headers: { cookie: secure.cookie, host: "demo.example", origin: "https://demo.example" }, payload: {} })).statusCode).toBe(303);
    expect((await f.app.inject({ url: "/login", headers: { origin: "https://evil.example" } })).statusCode).toBe(200);
  });

  it("treats malformed session cookies as signed out without a server error", async () => {
    const f = setup();
    const headers = { cookie: "session=%E0%A4%A" };
    expect((await f.app.inject({ url: "/", headers })).headers.location).toBe("/login");
    expect((await f.app.inject({ url: "/agent", headers })).statusCode).toBe(302);
    expect((await f.app.inject({ method: "POST", url: "/logout", headers })).statusCode).toBe(401);
    expect((await f.app.inject({ url: "/rankings", headers })).statusCode).toBe(200);
  });

  it("enforces credential and instruction limits before hashing or saving and rejects oversized bodies", async () => {
    const f = setup();
    const valid = { email: "bounded@example.test", displayName: "Bounded", password: "password" };
    for (const patch of [{ email: "a".repeat(255) }, { displayName: "n".repeat(81) }, { password: "p".repeat(1025) }, { email: [] }]) {
      const response = await f.post("/register", { ...valid, ...patch });
      expect(response.statusCode).toBe(400);
    }
    for (const patch of [{ email: "a".repeat(255) }, { password: "p".repeat(1025) }, { password: [] }]) {
      expect((await f.post("/login", { ...valid, ...patch })).statusCode).toBe(400);
    }
    expect(f.passwords.hash).not.toHaveBeenCalled();
    expect(f.passwords.verify).not.toHaveBeenCalled();
    for (const key of ["persona", "playbook", "context"]) {
      const response = await f.post("/agent", { [key]: "x".repeat(16001) });
      expect(response.statusCode).toBe(400);
      expect(response.body).toContain("16000 characters");
    }
    expect(f.store.getAgent(f.coach.id).persona).toBe("");
    const boundary = { persona: "x".repeat(16000), playbook: "y".repeat(16000), context: "z".repeat(16000) };
    expect((await f.post("/agent", boundary)).statusCode).toBe(303);
    expect(f.store.getAgent(f.coach.id)).toMatchObject(boundary);
    expect((await f.post("/agent", { persona: "x".repeat(65536) })).statusCode).toBe(413);
  });

  it("returns 409 for a concurrent duplicate registration without hiding other store failures", async () => {
    const f = setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.passwords.hash.mockImplementation(async password => { await gate; return `fixture:${password}`; });
    const payload = { email: "race@example.test", displayName: "Race", password: "password" };
    const requests = [f.post("/register", payload), f.post("/register", payload)].map(request => request.then(response => response));
    try { await vi.waitFor(() => expect(f.passwords.hash).toHaveBeenCalledTimes(2)); }
    finally { release(); }
    const responses = await Promise.all(requests);
    expect(responses.map(response => response.statusCode).sort()).toEqual([303, 409]);
    expect(responses.find(response => response.statusCode === 409)!.body).toContain("That email is already registered");
    vi.spyOn(f.asyncStore, "createCoach").mockRejectedValueOnce(new Error("Store unavailable"));
    expect((await f.post("/register", { ...payload, email: "other@example.test" })).statusCode).toBe(500);
  });

  it("keeps native password and SQLite dependencies out of the HTTP bundle", async () => {
    const result = await build({ entryPoints: ["src/http/app.ts"], bundle: true, platform: "node", format: "esm", write: false, metafile: true, logLevel: "silent" });
    const inputs = Object.keys(result.metafile!.inputs).join("\n");
    expect(inputs).not.toMatch(/argon2|better-sqlite3|store\/db\.ts|password-node\.ts/);
  });

  it.each(["active", "pending"])("maps the known %s demo capacity error to 429 and hides unexpected exception details", async capacity => {
    const f = setup();
    vi.spyOn(f.asyncStore, "createMatch").mockRejectedValueOnce(new Error(`D1_ERROR: Demo ${capacity} match limit reached. Please retry later.: SQLITE_CONSTRAINT`));
    const limited = await f.post("/matches", { gameId: "four" });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");
    expect(limited.body).toContain(capacity === "active" ? "wait for a match to finish" : "use an existing invitation");
    expect(limited.body).not.toContain("SQLITE");
    vi.spyOn(f.asyncStore, "createMatch").mockRejectedValueOnce(new Error("Private database limit reached: secret details"));
    const failed = await f.post("/matches", { gameId: "four" });
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toMatch(/Private|secret|database/);
    expect((await f.post("/matches", { gameId: "four" })).statusCode).toBe(303);
  });
});
