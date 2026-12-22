import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { onTestFinished, test } from "vitest";
import { recoveryHarness, persisted, sitePassword, waitFor } from "./recovery-harness.mjs";

type Harness = Awaited<ReturnType<typeof recoveryHarness>>;
type Prompt = { messages: Array<{ role: string; content: string }> };
const keyData = {
  is_management_key: false, is_provisioning_key: false,
  limit: 5, limit_reset: null, limit_remaining: 5,
};
const original = { persona: "Frozen careful coach", playbook: "Prefer safe legal moves.", context: "First classroom lesson." };
const edited = { persona: "Changed after creation", playbook: "A new playbook.", context: "Second lesson." };
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

async function enterAndSave(harness: Harness) {
  const denied = await harness.request("/matches");
  assert.equal(denied.status, 303);
  assert.match(denied.headers.get("location"), /^\/site-access\?/);
  await denied.arrayBuffer();
  const admitted = await harness.request("/site-access", { password: sitePassword });
  assert.equal(admitted.status, 303, await admitted.text());
  const registered = await harness.request("/register", {
    email: `ai-integration-${randomUUID()}@example.test`, displayName: "AI integration coach",
    password: "Local-only-integration-password-2026!",
  });
  assert.equal(registered.status, 303, await registered.text());
  assert.match(registered.headers.get("set-cookie"), /session=.*HttpOnly/);
  await saveAgent(harness, original);
}

async function saveAgent(harness: Harness, coaching: typeof original) {
  const saved = await harness.request("/agent", coaching);
  assert.equal(saved.status, 303, await saved.text());
  assert.equal(saved.headers.get("location"), "/agent?saved=1");
}

async function createMatch(harness: Harness, mode = "ai-practice") {
  const created = await harness.request("/matches", { gameId: "tictactoe", mode });
  assert.equal(created.status, 303, await created.text());
  const location = created.headers.get("location");
  assert.match(location, /^\/matches\/[0-9a-f-]{36}$/);
  return location.split("/").at(-1);
}

async function reservations(harness: Harness) {
  const db = await harness.database();
  return (await db.prepare("SELECT * FROM ai_requests ORDER BY id").all()).results;
}

async function finished(harness: Harness, id: string) {
  return waitFor("AI practice persists its terminal result", () => persisted(harness, id),
    state => state.match.status === "finished");
}

function legalReply(prompt: Prompt) {
  const text = prompt.messages.find(message => message.role === "user")?.content;
  assert.ok(text);
  assert.match(text, /^seat: 0$/m, "Only the human coach's seat may use the provider");
  const line = text.split("\n").find(value => value.startsWith("legal: "));
  assert.ok(line);
  const legal = JSON.parse(line.slice("legal: ".length));
  assert.ok(Array.isArray(legal) && legal.length > 0);
  return json({ choices: [{ message: { content: JSON.stringify(legal[0]), reasoning: "fixture reasoning must not persist" } }] });
}

function assertTerminal(state, result?: string) {
  assert.equal(state.match.engine, "ai");
  assert.equal(state.match.mode, "practice");
  assert.equal(state.match.status, "finished");
  if (result) assert.equal(state.match.result, result);
  else assert.ok(["decided", "draw"].includes(state.match.result));
  assert.deepEqual(state.events.map(event => event.seq), state.events.map((_, i) => i + 1));
  const terminal = state.events.filter(event => event.type === "result");
  assert.equal(terminal.length, 1);
  assert.equal(state.events.at(-1).type, "result");
  assert.deepEqual(JSON.parse(terminal[0].payload_json), {
    result: state.match.result, winnerSeat: state.match.winner_seat,
    forfeitSeat: state.match.forfeit_seat, forfeitCause: state.match.forfeit_cause,
  });
  assert.ok(!JSON.stringify(state).includes("fixture reasoning must not persist"));
}

async function assertReplay(harness: Harness, state, completedBoard: boolean) {
  const page = await harness.request(`/matches/${state.match.id}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /AI practice/);
  const response = await harness.request(`/matches/${state.match.id}/position?seq=${state.events.at(-1).seq}`);
  assert.equal(response.status, 200, await response.clone().text());
  const position = await response.json();
  assert.equal(position.result.result, state.match.result);
  assert.equal(position.result.winnerSeat, state.match.winner_seat);
  if (completedBoard) {
    assert.notEqual(position.view.outcome, "ongoing");
    assert.equal(position.view.outcome === "draw" ? null : position.view.outcome.winner, state.match.winner_seat);
  }
}

// All match creation and coaching changes cross the real HTTP gate/routes; only
// outbound OpenRouter replies and explicit exhausted-budget fixtures are synthetic.
test("AI practice completes through Worker/D1/DO with frozen coaching, paid seat 0, replay, and an offline adjacent demo", async t => {
  const prompts: Prompt[] = [];
  const requests: string[] = [];
  let release!: () => void;
  const firstReply = new Promise<void>(resolve => { release = resolve; });
  const harness = await recoveryHarness({ openRouter: async (request: Request) => {
    requests.push(`${request.method} ${new URL(request.url).pathname}`);
    assert.equal(request.headers.get("authorization"), "Bearer local-fixture-key-not-real");
    if (request.method === "GET" && new URL(request.url).pathname === "/api/v1/key") return json({ data: keyData });
    assert.equal(request.method, "POST");
    assert.equal(request.url, "https://openrouter.ai/api/v1/chat/completions");
    const prompt = await request.json() as Prompt;
    prompts.push(prompt);
    const rows = await reservations(harness);
    assert.equal(rows.length, prompts.length, "Each POST already has its committed D1 reservation");
    assert.equal(rows.at(-1).reserved_micros, Math.ceil(((Buffer.byteLength(JSON.stringify(prompt.messages)) + 4096) * 0.825 + 2048 * 4.125) * 1.1) + 1000);
    if (prompts.length === 1) await firstReply;
    return legalReply(prompt);
  } });
  t.onTestFinished(async () => { release(); await harness.close(); });
  await enterAndSave(harness);
  const id = await createMatch(harness);
  await waitFor("first paid request is held", async () => prompts.length, count => count === 1);
  const created = await persisted(harness, id);
  assert.equal(created.match.engine, "ai");
  assert.equal(created.match.status, "active");
  const snapshot = JSON.parse(created.seats.find(seat => seat.seat === 0).snapshot_json);
  for (const [field, value] of Object.entries(original)) assert.equal(snapshot[field], value);
  await saveAgent(harness, edited);
  const editor = await harness.request("/agent");
  assert.equal(editor.status, 200);
  assert.match(await editor.text(), /Changed after creation/);
  release();
  const state = await finished(harness, id);
  assertTerminal(state);
  assert.equal(state.match.forfeit_cause, "");
  assert.deepEqual(state.seats, created.seats);
  const humanActions = state.events.filter(event => event.type === "action" && JSON.parse(event.payload_json).seat === 0);
  const botActions = state.events.filter(event => event.type === "action" && JSON.parse(event.payload_json).seat === 1);
  assert.ok(humanActions.length > 0 && botActions.length > 0);
  assert.equal(prompts.length, humanActions.length);
  for (const prompt of prompts) {
    const text = prompt.messages.find(message => message.role === "user")!.content;
    assert.match(text, /^seat: 0$/m);
    const coachingLine = text.split("\n").find(line => line.startsWith("coaching: "))!;
    assert.deepEqual(JSON.parse(coachingLine.slice("coaching: ".length)), snapshot);
    assert.ok(!JSON.stringify(prompt).includes(edited.persona));
  }
  const rows = await reservations(harness);
  assert.equal(rows.length, prompts.length);
  assert.ok(rows.every(row => row.match_id === id));
  assert.equal(requests.filter(value => value === "GET /api/v1/key").length, prompts.length + 1);
  await assertReplay(harness, state, true);
  const callsBeforeDemo = [...requests];
  const demoId = await createMatch(harness, "practice");
  const demo = await finished(harness, demoId);
  assert.equal(demo.match.engine, "demo");
  assert.ok(["decided", "draw"].includes(demo.match.result));
  assert.deepEqual(requests, callsBeforeDemo, "Adjacent demo practice must make no OpenRouter requests, including key checks");
  assert.deepEqual(await reservations(harness), rows);
});

test("unlimited, resetting and failed key preflights return HTTP 409 without creating a match", async t => {
  let response = () => json({ data: keyData });
  const requests: string[] = [];
  const harness = await recoveryHarness({ openRouter: async (request: Request) => {
    requests.push(`${request.method} ${new URL(request.url).pathname}`);
    return response();
  } });
  t.onTestFinished(() => harness.close());
  await enterAndSave(harness);
  const failures = [
    () => json({ data: { ...keyData, limit: null } }),
    () => json({ data: { ...keyData, limit_reset: "monthly" } }),
    () => new Response("private key-service diagnostic", { status: 503 }),
  ];
  for (const failure of failures) {
    response = failure;
    const denied = await harness.request("/matches", { gameId: "tictactoe", mode: "ai-practice" });
    assert.equal(denied.status, 409);
    const html = await denied.text();
    assert.match(html, /AI practice unavailable/);
    assert.ok(!html.includes("private key-service diagnostic"));
    const db = await harness.database();
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM matches").first()).n, 0);
    assert.deepEqual(await reservations(harness), []);
  }
  assert.deepEqual(requests, failures.map(() => "GET /api/v1/key"));
});

test("provider failures persist a model-error forfeit with two charged admissions and no silent demo fallback", async t => {
  let posts = 0;
  const harness = await recoveryHarness({ openRouter: async (request: Request) => {
    if (request.method === "GET") return json({ data: keyData });
    posts++;
    return new Response("private provider diagnostic", { status: 503 });
  } });
  t.onTestFinished(() => harness.close());
  await enterAndSave(harness);
  const id = await createMatch(harness);
  const state = await finished(harness, id);
  assertTerminal(state, "forfeit");
  assert.equal(state.match.forfeit_cause, "model_error");
  assert.equal(state.match.forfeit_seat, 0);
  assert.equal(state.match.winner_seat, 1);
  assert.equal(posts, 2);
  const rows = await reservations(harness);
  assert.equal(rows.length, posts);
  assert.ok(rows.every(row => row.match_id === id && row.reserved_micros > 0));
  assert.equal(state.events.filter(event => event.type === "action" && JSON.parse(event.payload_json).seat === 0).length, 0);
  assert.ok(!JSON.stringify(state).includes("private provider diagnostic"));
  await assertReplay(harness, state, false);
});

test.each([0, 0.000001])("valid key credit depleted to %s after preflight forfeits once with zero POSTs or reservations", async (remaining) => {
  let checks = 0;
  let posts = 0;
  const harness = await recoveryHarness({ openRouter: async (request: Request) => {
    if (request.method === "GET") {
      checks++;
      return json({ data: { ...keyData, limit_remaining: checks === 1 ? 5 : remaining } });
    }
    posts++;
    return legalReply(await request.json() as Prompt);
  } });
  onTestFinished(() => harness.close());
  await enterAndSave(harness);
  const id = await createMatch(harness);
  const state = await finished(harness, id);
  assertTerminal(state, "forfeit");
  assert.equal(state.match.forfeit_cause, "budget_exhausted");
  assert.equal(state.match.forfeit_seat, 0);
  assert.equal(checks, 2, "One creation preflight and one turn check; no provider-error retry");
  assert.equal(posts, 0);
  assert.deepEqual(await reservations(harness), []);
  assert.equal(state.events.filter(event => event.type === "action" && JSON.parse(event.payload_json).seat === 0).length, 0);
  await assertReplay(harness, state, false);
});

test("exhausted D1 preflight rejects a new AI match without creating rows or contacting OpenRouter", async t => {
  let requests = 0;
  const harness = await recoveryHarness({ openRouter: async () => {
    requests++;
    return json({ data: keyData });
  } });
  t.onTestFinished(() => harness.close());
  await enterAndSave(harness);
  const db = await harness.database();
  await db.prepare("INSERT INTO ai_requests (match_id, reserved_micros) VALUES (?, ?)")
    .bind("previously-charged-fixture-match", 5_000_000).run();
  const before = await reservations(harness);
  const denied = await harness.request("/matches", { gameId: "tictactoe", mode: "ai-practice" });
  assert.equal(denied.status, 409);
  assert.match(await denied.text(), /budget or request limit reached/);
  for (const table of ["matches", "seats", "events"]) {
    assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n, 0);
  }
  assert.equal(requests, 0);
  assert.deepEqual(await reservations(harness), before);
});

test("budget exhausted after creation forfeits once and blocks new matches/rematches after restart", async t => {
  let posts = 0;
  let checks = 0;
  let release!: () => void;
  const turnCheck = new Promise<void>(resolve => { release = resolve; });
  const harness = await recoveryHarness({ openRouter: async (request: Request) => {
    if (request.method === "GET") {
      checks++;
      if (checks === 2) await turnCheck;
      return json({ data: keyData });
    }
    posts++;
    return legalReply(await request.json() as Prompt);
  } });
  t.onTestFinished(async () => { release(); await harness.close(); });
  await enterAndSave(harness);
  const id = await createMatch(harness);
  await waitFor("turn key check after successful creation preflight", async () => checks, count => count === 2);
  // Another match consumes the last allowance between creation preflight and paid admission.
  const db = await harness.database();
  await db.prepare("INSERT INTO ai_requests (match_id, reserved_micros) VALUES (?, ?)")
    .bind("previously-charged-fixture-match", 5_000_000).run();
  const before = await reservations(harness);
  release();
  const state = await finished(harness, id);
  assertTerminal(state, "forfeit");
  assert.equal(state.match.forfeit_cause, "budget_exhausted");
  assert.equal(state.match.forfeit_seat, 0);
  assert.equal(posts, 0);
  assert.equal(checks, 2, "Budget denial must terminate the turn without provider retries");
  assert.deepEqual(await reservations(harness), before);
  await harness.restart();
  assert.deepEqual(await reservations(harness), before);
  const restartedDb = await harness.database();
  const counts = () => restartedDb.prepare(`SELECT
    (SELECT COUNT(*) FROM matches) AS matches,
    (SELECT COUNT(*) FROM seats) AS seats,
    (SELECT COUNT(*) FROM events) AS events`).first();
  const beforeCounts = await counts();
  for (const path of ["/matches", `/matches/${id}/rematch`]) {
    const denied = await harness.request(path, { gameId: "tictactoe", mode: "ai-practice" });
    assert.equal(denied.status, 409);
    assert.match(await denied.text(), /budget or request limit reached/);
    assert.deepEqual(await counts(), beforeCounts, "Rejected creation/rematch must add zero match, seat or event rows");
    assert.deepEqual(await persisted(harness, id), state);
  }
  assert.equal(checks, 2, "Exhausted D1 preflight must not contact OpenRouter");
  assert.equal(posts, 0);
  assert.deepEqual(await reservations(harness), before);
});

test("a truncated paid response consumes a fresh retry reservation and all charges survive workerd restart", async t => {
  const prompts: Prompt[] = [];
  const reservationIds: number[] = [];
  const harness = await recoveryHarness({ openRouter: async (request: Request) => {
    if (request.method === "GET") return json({ data: keyData });
    const prompt = await request.json() as Prompt;
    prompts.push(prompt);
    const rows = await reservations(harness);
    assert.equal(rows.length, prompts.length);
    reservationIds.push(rows.at(-1).id);
    // The paid request reached the provider; the response was lost before a complete JSON envelope arrived.
    if (prompts.length === 1) return new Response('{"choices":[', { headers: { "Content-Type": "application/json" } });
    return legalReply(prompt);
  } });
  t.onTestFinished(() => harness.close());
  await enterAndSave(harness);
  const id = await createMatch(harness);
  const state = await finished(harness, id);
  assertTerminal(state);
  assert.ok(prompts.length >= 2);
  assert.deepEqual(prompts[0], prompts[1], "The lost-response retry must replay the same turn");
  assert.notEqual(reservationIds[0], reservationIds[1], "Retries must not reuse or refund a reservation");
  const humanActions = state.events.filter(event => event.type === "action" && JSON.parse(event.payload_json).seat === 0);
  assert.equal(prompts.length, humanActions.length + 1);
  const rows = await reservations(harness);
  assert.equal(rows.length, prompts.length);
  assert.deepEqual(rows.map(row => row.id), reservationIds);
  const requestsBeforeRestart = prompts.length;
  await harness.restart();
  assert.equal(harness.generation, 2);
  assert.deepEqual(await reservations(harness), rows);
  assert.deepEqual(await persisted(harness, id), state);
  await assertReplay(harness, state, true);
  await (await harness.coordinator(id)).start(id);
  await delay(750);
  assert.equal(prompts.length, requestsBeforeRestart, "A late start after restart must not retry paid calls");
  assert.deepEqual(await reservations(harness), rows);
  assert.deepEqual(await persisted(harness, id), state);
});
