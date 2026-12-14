import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStore, type MatchRow } from "../../src/store/db.ts";
import { AI_BUDGET_MICROS, AI_MATCH_REQUEST_LIMIT, AI_REQUEST_LIMIT, AI_MATCH_START_MICROS } from "../../src/store/contract.ts";
import { aiFixture, aiMigration, initialMigration, migrationStatements } from "./ai-fixture.ts";

describe.each(["node", "d1"] as const)("%s AI reservation contract", adapter => {
  let fixture: Awaited<ReturnType<typeof aiFixture>>;
  let number = 0;
  beforeEach(async () => { fixture = await aiFixture(adapter); number = 0; }, 30_000);
  afterEach(async () => { await fixture?.close(); });
  const coach = () => fixture.store.createCoach({ email: `coach-${++number}@example.com`, displayName: "Coach", passwordHash: "test" });
  async function practice(engine: "ai" | "demo" = "ai") {
    return fixture.store.createPracticeMatch((await coach()).id, "four", engine);
  }
  const totals = () => fixture.rows("SELECT COUNT(*) AS n, COALESCE(SUM(reserved_micros), 0) AS micros FROM ai_requests");

  it("checks allowance without reserving and rejects insufficient remaining micros", async () => {
    expect(await fixture.store.hasAIAllowance(AI_MATCH_START_MICROS)).toBe(true);
    expect(await totals()).toEqual([{ n: 0, micros: 0 }]);
    const match = await practice();
    expect(await fixture.store.reserveAIRequest(match.id, AI_BUDGET_MICROS - AI_MATCH_START_MICROS)).toBe(true);
    expect(await fixture.store.hasAIAllowance(AI_MATCH_START_MICROS)).toBe(true);
    expect(await fixture.store.hasAIAllowance(AI_MATCH_START_MICROS + 1)).toBe(false);
    expect(await totals()).toEqual([{ n: 1, micros: AI_BUDGET_MICROS - AI_MATCH_START_MICROS }]);
    expect(await fixture.store.reserveAIRequest(match.id, 1)).toBe(true);
    expect(await fixture.reopen().hasAIAllowance(AI_MATCH_START_MICROS)).toBe(false);
    expect(await fixture.store.hasAIAllowance(1)).toBe(true);
    const before = fixture.queryCount();
    for (const amount of [0, -1, 0.5, NaN, Infinity, AI_BUDGET_MICROS + 1]) {
      expect(await fixture.store.hasAIAllowance(amount)).toBe(false);
    }
    expect(fixture.queryCount()).toBe(before);
  });

  it("checks the lifetime count boundary even with enough remaining money", async () => {
    await fixture.rows(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 999)
      INSERT INTO ai_requests (match_id, reserved_micros) SELECT 'old', 1 FROM n`);
    expect(await fixture.store.hasAIAllowance(AI_MATCH_START_MICROS)).toBe(true);
    await fixture.rows("INSERT INTO ai_requests (match_id, reserved_micros) VALUES ('old', 1)");
    expect(await fixture.store.hasAIAllowance(AI_MATCH_START_MICROS)).toBe(false);
    expect(await totals()).toEqual([{ n: 1000, micros: 1000 }]);
  });

  it("labels recent results and frozen snapshots by engine and mode", async () => {
    const owner = await coach();
    const other = await coach();
    const expected: string[] = [];
    for (const [mode, engine, prefix] of [
      ["practice", "demo", "Demo practice: "], ["practice", "ai", "AI practice: "],
      ["ranked", "demo", "Demo: "], ["ranked", "ai", ""],
    ] as const) {
      const match = mode === "practice"
        ? await fixture.store.createPracticeMatch(owner.id, "four", engine)
        : await fixture.store.createMatch(owner.id, "four", engine);
      if (mode === "ranked") await fixture.store.joinMatch(match.id, other.id);
      await fixture.store.finishMatch({ matchId: match.id, result: "forfeit", winnerSeat: 1, forfeitSeat: 0, forfeitCause: "model_error" });
      const line = `${prefix}four, ${mode === "practice" ? "Practice opponent" : "Coach"}, loss model_error`;
      expected.push(line);
      expect((await fixture.store.record(owner.id)).find(row => row.match.id === match.id)?.line).toBe(line);
    }
    expect((await fixture.store.snapshotFor(owner.id)).results.sort()).toEqual(expected.sort());
    const next = await fixture.store.createPracticeMatch(owner.id, "four", "ai");
    const seats = await fixture.store.seats(next.id);
    expect(JSON.parse(seats[0].snapshot_json).results.sort()).toEqual(expected.sort());
    await fixture.store.finishMatch({ matchId: next.id, result: "draw", winnerSeat: null });
    expect((await fixture.store.record(owner.id)).find(row => row.match.id === next.id)?.line).toBe("AI practice: four, Practice opponent, draw");
  });

  it("persists adapter defaults and explicit engines through reads and coach history", async () => {
    for (const engine of [undefined, "demo", "ai"] as const) {
      const owner = await coach();
      const expected = engine ?? (adapter === "node" ? "ai" : "demo");
      const matches = [
        await fixture.store.createPracticeMatch(owner.id, "four", engine),
        await fixture.store.createMatch(owner.id, "tictactoe", engine),
      ];
      for (const match of matches) {
        expect(match.engine).toBe(expected);
        expect((await fixture.store.getMatch(match.id))?.engine).toBe(expected);
      }
      expect((await fixture.store.coachMatches(owner.id)).map(m => m.engine)).toEqual([expected, expected]);
      await fixture.store.finishMatch({ matchId: matches[0].id, result: "draw", winnerSeat: null });
      expect((await fixture.store.record(owner.id))[0].match.engine).toBe(expected);
      expect((await fixture.store.coachMatches(owner.id)).find(m => m.id === matches[0].id)?.engine).toBe(expected);
    }
  });

  it("rejects missing, demo, ranked, waiting and finished matches without consuming allowance", async () => {
    const active = await practice();
    const demo = await practice("demo");
    const ranked = await fixture.store.createMatch((await coach()).id, "four", "ai");
    expect(await fixture.store.reserveAIRequest(ranked.id, 1)).toBe(false);
    await fixture.store.joinMatch(ranked.id, (await coach()).id);
    const waiting = await practice();
    await fixture.rows("UPDATE matches SET status = 'waiting' WHERE id = ?", waiting.id);
    const finished = await practice();
    await fixture.store.finishMatch({ matchId: finished.id, result: "draw", winnerSeat: null });
    for (const id of ["missing", "' OR 1=1 --", demo.id, ranked.id, waiting.id, finished.id]) {
      expect(await fixture.store.reserveAIRequest(id, 1)).toBe(false);
    }
    expect(await totals()).toEqual([{ n: 0, micros: 0 }]);
    const before = fixture.queryCount();
    expect(await fixture.store.reserveAIRequest(active.id, 250)).toBe(true);
    expect(fixture.queryCount() - before).toBe(1);
    expect(await totals()).toEqual([{ n: 1, micros: 250 }]);
    const [row] = await fixture.rows("SELECT * FROM ai_requests");
    expect(row).toMatchObject({ id: 1, match_id: active.id, reserved_micros: 250 });
    expect(Number.isNaN(Date.parse(row.created_at as string))).toBe(false);
  });

  it("rejects unsafe or non-positive reservation amounts before issuing SQL", async () => {
    const match = await practice();
    const before = fixture.queryCount();
    for (const amount of [0, -1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, AI_BUDGET_MICROS + 1, "1", null, undefined]) {
      expect(await fixture.store.reserveAIRequest(match.id, amount as number)).toBe(false);
    }
    expect(fixture.queryCount()).toBe(before);
    expect(await totals()).toEqual([{ n: 0, micros: 0 }]);
  });

  it("admits exactly 160 requests per match under concurrent attempts, including retries", async () => {
    const match = await practice();
    const stores = [fixture.store, fixture.reopen()];
    const results = await Promise.all(Array.from({ length: 200 }, (_, i) => stores[i % 2].reserveAIRequest(match.id, 1)));
    expect(results.filter(Boolean)).toHaveLength(AI_MATCH_REQUEST_LIMIT);
    expect(await totals()).toEqual([{ n: 160, micros: 160 }]);
    expect(await fixture.store.hasAIAllowance(AI_MATCH_START_MICROS)).toBe(true);
    expect(await fixture.store.reserveAIRequest((await practice()).id, 1)).toBe(true);
  });

  it("admits exactly 1000 lifetime requests across matches under concurrent attempts", async () => {
    const matches: MatchRow[] = [];
    for (let i = 0; i < 8; i++) matches.push(await practice());
    const results = await Promise.all(Array.from({ length: 1200 }, (_, i) =>
      fixture.store.reserveAIRequest(matches[i % matches.length].id, 1)));
    expect(results.filter(Boolean)).toHaveLength(AI_REQUEST_LIMIT);
    expect(await totals()).toEqual([{ n: 1000, micros: 1000 }]);
    expect(await fixture.store.hasAIAllowance(1)).toBe(false);
    const counts = await fixture.rows("SELECT COUNT(*) AS n FROM ai_requests GROUP BY match_id");
    expect(counts.every(row => Number(row.n) <= AI_MATCH_REQUEST_LIMIT)).toBe(true);
    expect(await fixture.reopen().reserveAIRequest((await practice()).id, 1)).toBe(false);
  }, 30_000);

  it("admits the exact budget once and never restores allowance after finish, deletion or adapter recreation", async () => {
    const first = await practice();
    const second = await practice();
    expect(await fixture.store.reserveAIRequest(first.id, AI_BUDGET_MICROS)).toBe(true);
    expect(await fixture.store.reserveAIRequest(second.id, 1)).toBe(false);
    await fixture.store.finishMatch({ matchId: first.id, result: "forfeit", winnerSeat: 1, forfeitSeat: 0, forfeitCause: "model_error" });
    await fixture.rows("DELETE FROM matches WHERE id = ?", first.id);
    expect(await fixture.reopen().reserveAIRequest(second.id, 1)).toBe(false);
    expect(await fixture.store.hasAIAllowance(1)).toBe(false);
    expect(await totals()).toEqual([{ n: 1, micros: 5_000_000 }]);
    await expect(fixture.rows("DELETE FROM ai_requests")).rejects.toThrow("append-only");
    await expect(fixture.rows("UPDATE ai_requests SET reserved_micros = 1")).rejects.toThrow("append-only");
    expect(await totals()).toEqual([{ n: 1, micros: 5_000_000 }]);
  });

  it("serializes competing budget reservations across matches without overspending", async () => {
    const matches = [await practice(), await practice(), await practice()];
    const stores = [fixture.store, fixture.reopen()];
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      stores[i % 2].reserveAIRequest(matches[i % 3].id, 600_000)));
    expect(results.filter(Boolean)).toHaveLength(8);
    expect(await fixture.store.reserveAIRequest(matches[0].id, 200_001)).toBe(false);
    expect(await fixture.store.reserveAIRequest(matches[0].id, 200_000)).toBe(true);
    expect(await fixture.store.reserveAIRequest(matches[1].id, 1)).toBe(false);
    expect(await totals()).toEqual([{ n: 9, micros: 5_000_000 }]);
  });
});

it("applies the additive D1 migration without changing legacy matches, seats or events", async () => {
  const fixture = await aiFixture("d1", false);
  try {
    await fixture.rows("INSERT INTO matches (id, game_id, mode, status, created_at) VALUES ('old', 'four', 'practice', 'active', '2026-01-01')");
    await fixture.rows("INSERT INTO seats VALUES ('old', 0, 'legacy', '{}')");
    await fixture.rows("INSERT INTO events VALUES ('old', 1, 'seated', '{}', '2026-01-01')");
    const [old] = await fixture.rows("SELECT * FROM matches");
    const seats = await fixture.rows("SELECT * FROM seats");
    const events = await fixture.rows("SELECT * FROM events");
    for (const sql of migrationStatements(aiMigration)) await fixture.rows(sql);
    expect(await fixture.store.getMatch("old")).toEqual({ ...old, engine: "demo" });
    expect(await fixture.rows("SELECT * FROM seats")).toEqual(seats);
    expect(await fixture.rows("SELECT * FROM events")).toEqual(events);
    expect(await fixture.store.reserveAIRequest("old", 1)).toBe(false);
    expect(await fixture.rows("SELECT * FROM ai_requests")).toEqual([]);
  } finally { await fixture.close(); }
}, 30_000);

it("migrates legacy Node rows to AI and preserves reservations and explicit engines across reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "battleai-ai-migration-"));
  const path = join(dir, "store.sqlite");
  try {
    const old = new Database(path);
    old.exec(initialMigration);
    old.exec("INSERT INTO matches (id, game_id, mode, status, created_at) VALUES ('old', 'four', 'practice', 'active', '2026-01-01')");
    old.exec("INSERT INTO seats VALUES ('old', 0, 'legacy', '{}'); INSERT INTO events VALUES ('old', 1, 'seated', '{}', '2026-01-01')");
    const match = old.prepare("SELECT * FROM matches").get() as Record<string, unknown>;
    const seats = old.prepare("SELECT * FROM seats").all();
    const events = old.prepare("SELECT * FROM events").all();
    old.close();
    let store = openStore(path);
    try {
      expect(store.getMatch("old")).toEqual({ ...match, engine: "ai" });
      expect(store.seats("old")).toEqual(seats);
      expect(store.events("old")).toEqual(events);
      expect(store.reserveAIRequest("old", AI_BUDGET_MICROS)).toBe(true);
      const owner = store.createCoach({ email: "demo@example.com", displayName: "Demo", passwordHash: "test" });
      const demo = store.createPracticeMatch(owner.id, "four", "demo");
      store.close();
      store = openStore(path);
      expect(store.getMatch(demo.id)?.engine).toBe("demo");
      expect(store.reserveAIRequest("old", 1)).toBe(false);
      expect(store.db.prepare("SELECT COUNT(*) AS n, SUM(reserved_micros) AS micros FROM ai_requests").get()).toEqual({ n: 1, micros: 5_000_000 });
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("enforces Node count and budget caps across independent concurrent database connections", async () => {
  const dir = mkdtempSync(join(tmpdir(), "battleai-ai-concurrency-"));
  const path = join(dir, "store.sqlite");
  const workers: Worker[] = [];
  const store = openStore(path);
  try {
    const owner = store.createCoach({ email: "concurrent@example.com", displayName: "Coach", passwordHash: "test" });
    const matches = Array.from({ length: 3 }, () => store.createPracticeMatch(owner.id, "four", "ai"));
    async function compete(ids: string[], amount: number, attempts = 75) {
      const tasks = Array.from({ length: 4 }, () => {
        const worker = new Worker(`
          const { parentPort, workerData } = require('node:worker_threads');
          (async () => {
            const { tsImport } = require('tsx/esm/api');
            const { openStore } = await tsImport(workerData.module, workerData.module);
            const store = openStore(workerData.path);
            parentPort.postMessage('ready');
            parentPort.once('message', () => {
              let admitted = 0;
              for (let i = 0; i < workerData.attempts; i++) admitted += Number(store.reserveAIRequest(workerData.ids[i % workerData.ids.length], workerData.amount));
              store.close();
              parentPort.postMessage(admitted);
            });
          })().catch(error => { throw error; });
        `, { eval: true, workerData: { path, ids, amount, attempts, module: new URL("../../src/store/db.ts", import.meta.url).href } });
        workers.push(worker);
        const ready = new Promise<void>((resolve, reject) => { worker.once("message", () => resolve()); worker.once("error", reject); });
        const result = new Promise<number>((resolve, reject) => {
          worker.on("message", message => { if (typeof message === "number") resolve(message); });
          worker.once("error", reject);
        });
        return { worker, ready, result };
      });
      await Promise.all(tasks.map(t => t.ready));
      tasks.forEach(t => t.worker.postMessage("start"));
      return (await Promise.all(tasks.map(t => t.result))).reduce((a, b) => a + b, 0);
    }
    expect(await compete([matches[0].id], 1)).toBe(160);
    expect(await compete(matches.slice(1).map(m => m.id), 600_000)).toBe(8);
    expect(store.db.prepare("SELECT COUNT(*) AS n, SUM(reserved_micros) AS micros FROM ai_requests").get()).toEqual({ n: 168, micros: 4_800_160 });
    const more = Array.from({ length: 8 }, () => store.createPracticeMatch(owner.id, "four", "ai"));
    expect(await compete(more.map(m => m.id), 1, 300)).toBe(832);
    expect(store.db.prepare("SELECT COUNT(*) AS n, SUM(reserved_micros) AS micros FROM ai_requests").get()).toEqual({ n: 1000, micros: 4_800_992 });
    expect(store.reserveAIRequest(more[0].id, 1)).toBe(false);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
