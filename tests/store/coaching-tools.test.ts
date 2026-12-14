import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStore, PRACTICE_COACH_ID, PRACTICE_NAME, type Coach, type Snapshot, type Store } from "../../src/store/db.ts";
import type { Seat } from "../../src/rules/types.ts";

const empty = { persona: "", playbook: "", context: "" };
const revised = { persona: "Patient", playbook: "Check threats", context: "Opening notes" };

describe("coaching versions and practice storage", () => {
  let store: Store;
  let number: number;
  beforeEach(() => {
    store = openStore(":memory:");
    number = 0;
  });
  afterEach(() => store.close());

  function coach(name = "Coach"): Coach {
    return store.createCoach({ email: `coach-${++number}@example.com`, displayName: name, passwordHash: "test" });
  }

  function ranked(host: Coach, guest: Coach) {
    const match = store.createMatch(host.id, "four");
    expect(match.mode).toBe("ranked");
    expect(store.joinMatch(match.id, guest.id)).toEqual({ ok: true });
    return match.id;
  }

  function snapshot(matchId: string, seat: Seat): Snapshot {
    return JSON.parse(store.seats(matchId)[seat].snapshot_json) as Snapshot;
  }

  it("starts each coach at v1 and saves only changed fields as consecutive immutable revisions", () => {
    const me = coach();
    const other = coach();
    const initial = store.getAgent(me.id);
    expect(store.getAgentVersion(me.id, initial.version_id)).toEqual({
      id: initial.version_id, coach_id: me.id, version: 1, ...empty, created_at: initial.updated_at,
    });
    store.saveAgent(me.id, empty);
    expect(store.getAgent(me.id)).toEqual(initial);
    expect(store.countAgentVersions(me.id)).toBe(1);
    for (const [index, field] of ["persona", "playbook", "context"].entries()) {
      const fields = { persona: store.getAgent(me.id).persona, playbook: store.getAgent(me.id).playbook,
        context: store.getAgent(me.id).context, [field]: "changed" };
      store.saveAgent(me.id, fields);
      store.saveAgent(me.id, fields);
      expect(store.countAgentVersions(me.id)).toBe(index + 2);
      expect(store.getAgentVersion(me.id, store.getAgent(me.id).version_id)).toMatchObject({ version: index + 2, ...fields });
    }
    expect(store.getAgentVersion(me.id, initial.version_id)).toMatchObject({ version: 1, ...empty });
    expect(store.listAgentVersions(other.id).map(row => row.version)).toEqual([1]);
    store.saveAgent("missing", revised);
    expect(store.countAgentVersions("missing")).toBe(0);
  });

  it("rolls back a revision if updating the current agent fails", () => {
    const me = coach();
    const initial = store.getAgent(me.id);
    store.db.exec(`CREATE TRIGGER reject_agent_update BEFORE UPDATE ON agents BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    expect(() => store.saveAgent(me.id, revised)).toThrow("test failure");
    expect(store.getAgent(me.id)).toEqual(initial);
    expect(store.countAgentVersions(me.id)).toBe(1);
    store.db.exec("DROP TRIGGER reject_agent_update");
    store.saveAgent(me.id, revised);
    expect(store.listAgentVersions(me.id).map(row => row.version)).toEqual([2, 1]);
  });

  it("scopes reads/restores to the owner and freezes both snapshots and versions at join", () => {
    const host = coach("Host");
    const guest = coach("Guest");
    const original = store.getAgent(host.id).version_id;
    const waiting = store.createMatch(host.id, "four");
    expect(store.seats(waiting.id)[0].snapshot_json).toBe("{}");
    store.saveAgent(host.id, revised);
    store.saveAgent(guest.id, { ...empty, context: "Guest notes" });
    const hostVersion = store.getAgent(host.id).version_id;
    const guestVersion = store.getAgent(guest.id).version_id;
    expect(store.joinMatch(waiting.id, guest.id)).toEqual({ ok: true });
    const frozen = store.seats(waiting.id);
    expect(snapshot(waiting.id, 0)).toEqual({ ...revised, results: [], versionId: hostVersion });
    expect(snapshot(waiting.id, 1).versionId).toBe(guestVersion);
    expect(store.getAgentVersion(guest.id, original)).toBeUndefined();
    expect(store.getAgentVersion("' OR 1=1 --", original)).toBeUndefined();
    expect(store.restoreAgentVersion(guest.id, original)).toBe(false);
    expect(store.restoreAgentVersion(host.id, -1)).toBe(false);
    expect(store.restoreAgentVersion(host.id, original)).toBe(true);
    expect(store.getAgent(host.id)).toMatchObject(empty);
    expect(store.listAgentVersions(host.id).map(row => row.version)).toEqual([3, 2, 1]);
    expect(store.getAgent(host.id).version_id).not.toBe(original);
    expect(store.restoreAgentVersion(host.id, original)).toBe(true);
    expect(store.countAgentVersions(host.id)).toBe(3);
    store.saveAgent(guest.id, revised);
    store.finishMatch({ matchId: waiting.id, result: "decided", winnerSeat: 0 });
    expect(store.seats(waiting.id)).toEqual(frozen);
    expect(store.getAgentVersion(host.id, hostVersion)).toMatchObject(revised);
    expect(store.listAgentVersions(host.id).map(row => row.rankedPlayed)).toEqual([0, 1, 0]);
    expect(store.listAgentVersions(guest.id).find(row => row.id === guestVersion)).toMatchObject({ rankedPlayed: 1, rankedLosses: 1 });
  });

  it("paginates version history newest first with an independent owner-scoped total", () => {
    const me = coach();
    const other = coach();
    for (let i = 2; i <= 23; i++) store.saveAgent(me.id, { ...empty, context: `Revision ${i}` });
    expect(store.countAgentVersions(me.id)).toBe(23);
    expect(store.listAgentVersions(me.id).map(row => row.version)).toEqual(Array.from({ length: 20 }, (_, i) => 23 - i));
    expect(store.listAgentVersions(me.id, 20, 20).map(row => row.version)).toEqual([3, 2, 1]);
    expect(store.listAgentVersions(me.id, 0)).toEqual([]);
    expect(store.listAgentVersions(me.id, 20, 23)).toEqual([]);
    expect(store.countAgentVersions(other.id)).toBe(1);
    expect(store.listAgentVersions("missing")).toEqual([]);
    expect(store.countAgentVersions("missing")).toBe(0);
  });

  it("atomically creates a frozen practice match with two named seats and no bot account", () => {
    const me = coach("Human");
    store.saveAgent(me.id, revised);
    const expected = store.snapshotFor(me.id);
    const match = store.createPracticeMatch(me.id, "fleet");
    expect(match).toMatchObject({ game_id: "fleet", mode: "practice", status: "active", result: "", ended_at: null });
    expect([0, 1]).toContain(match.first_seat);
    expect(match.started_at).toBe(match.created_at);
    expect(store.activeMatchIds()).toContain(match.id);
    expect(snapshot(match.id, 0)).toEqual(expected);
    expect(store.seats(match.id).map(row => row.coach_id)).toEqual([me.id, PRACTICE_COACH_ID]);
    expect(snapshot(match.id, 1)).toMatchObject({ persona: expect.stringContaining("Deterministic"), results: [] });
    expect(snapshot(match.id, 1).versionId).toBeUndefined();
    expect(store.parsedEvents(match.id).map(row => ({ seq: row.seq, type: row.type, payload: row.payload }))).toEqual([
      { seq: 1, type: "seated", payload: { seat: 0, displayName: "Human" } },
      { seq: 2, type: "seated", payload: { seat: 1, displayName: PRACTICE_NAME } },
    ]);
    const frozen = store.seats(match.id);
    store.saveAgent(me.id, empty);
    expect(store.seats(match.id)).toEqual(frozen);
    expect(store.coachMatches(me.id)[0]).toMatchObject({ mode: "practice", opponentName: PRACTICE_NAME });
    expect(store.joinMatch(match.id, coach().id)).toEqual({ ok: false, error: "Match is not open." });
    expect(store.coachById(PRACTICE_COACH_ID)).toBeUndefined();
    expect(store.getAgent(PRACTICE_COACH_ID)).toBeUndefined();
    expect(store.countAgentVersions(PRACTICE_COACH_ID)).toBe(0);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE coach_id = ?").get(PRACTICE_COACH_ID)).toEqual({ n: 0 });
    const again = store.createPracticeMatch(me.id, "four");
    expect(snapshot(again.id, 1)).toEqual(snapshot(match.id, 1));
  });

  it("rejects invalid practice coaches and rolls back all match data on a seating failure", () => {
    for (const id of ["missing", PRACTICE_COACH_ID, "' OR 1=1 --"]) {
      expect(() => store.createPracticeMatch(id, "four")).toThrow("Coach not found.");
    }
    const me = coach();
    store.db.exec(`CREATE TRIGGER reject_bot BEFORE INSERT ON seats WHEN NEW.seat = 1 BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    expect(() => store.createPracticeMatch(me.id, "four")).toThrow("test failure");
    for (const table of ["matches", "seats", "events"]) {
      expect(store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    store.db.exec("DROP TRIGGER reject_bot");
    expect(store.createPracticeMatch(me.id, "four").status).toBe("active");
  });

  it("attributes finished outcomes to seat versions, separates practice, and leaves legacy/orphan seats unattributed", () => {
    const me = coach("Human");
    const other = coach("Other");
    const practiceOnly = coach("Practice only");
    const firstVersion = store.getAgent(me.id).version_id;
    const win = ranked(me, other);
    store.finishMatch({ matchId: win, result: "decided", winnerSeat: 0 });
    const loss = ranked(other, me);
    store.finishMatch({ matchId: loss, result: "forfeit", winnerSeat: 0, forfeitSeat: 1, forfeitCause: "invalid_action" });
    const draw = ranked(other, me);
    store.finishMatch({ matchId: draw, result: "draw", winnerSeat: null });
    for (const winnerSeat of [0, 1, null] as const) {
      const match = store.createPracticeMatch(me.id, "four");
      store.finishMatch({ matchId: match.id, result: winnerSeat === null ? "draw" : "decided", winnerSeat });
    }
    const onlyPractice = store.createPracticeMatch(practiceOnly.id, "fleet");
    store.finishMatch({ matchId: onlyPractice.id, result: "decided", winnerSeat: 0 });
    const baselineRanking = store.rankings({ limit: 20, offset: 0 });
    expect(baselineRanking.total).toBe(2);
    expect(baselineRanking.rows.find(row => row.coachId === me.id)).toMatchObject({ played: 3, wins: 1, losses: 1, draws: 1 });
    expect(store.rankings({ gameId: "fleet", limit: 20, offset: 0 })).toEqual({ rows: [], total: 0 });
    expect(store.rankings({ gameId: "four", limit: 20, offset: 0 })).toEqual(baselineRanking);
    store.saveAgent(me.id, revised);
    const secondVersion = store.getAgent(me.id).version_id;
    const next = store.createPracticeMatch(me.id, "four");
    store.finishMatch({ matchId: next.id, result: "forfeit", winnerSeat: 1, forfeitSeat: 0, forfeitCause: "model_error" });
    expect(store.rankings({ limit: 20, offset: 0 })).toEqual(baselineRanking);
    ranked(me, other); // Unfinished matches do not count.
    store.createPracticeMatch(me.id, "four");
    store.createMatch(me.id, "four");
    for (const versionId of [undefined, 999999, store.getAgent(other.id).version_id]) {
      const legacy = ranked(me, other);
      store.db.prepare("UPDATE seats SET snapshot_json = ? WHERE match_id = ? AND seat = 0")
        .run(JSON.stringify({ ...empty, results: [], ...(versionId === undefined ? {} : { versionId }) }), legacy);
      store.finishMatch({ matchId: legacy, result: "decided", winnerSeat: 0 });
    }
    expect(store.listAgentVersions(me.id)).toEqual([
      expect.objectContaining({ id: secondVersion, rankedPlayed: 0, rankedWins: 0, rankedLosses: 0, rankedDraws: 0,
        practicePlayed: 1, practiceWins: 0, practiceLosses: 1, practiceDraws: 0 }),
      expect.objectContaining({ id: firstVersion, rankedPlayed: 3, rankedWins: 1, rankedLosses: 1, rankedDraws: 1,
        practicePlayed: 3, practiceWins: 1, practiceLosses: 1, practiceDraws: 1 }),
    ]);
    expect(store.listAgentVersions(other.id)[0]).toMatchObject({ rankedPlayed: 6, rankedWins: 1, rankedLosses: 4, rankedDraws: 1 });
    const practiceRecord = store.record(me.id).find(row => row.match.id === next.id)!;
    expect(practiceRecord).toMatchObject({ opponent: PRACTICE_NAME, line: "AI practice: four, Practice opponent, loss model_error" });
    expect(store.snapshotFor(me.id).results).toContain(practiceRecord.line);
    expect(store.record(me.id).find(row => row.match.id === win)?.line).toBe("four, Other, win");
  });
});

it("migrates an old SQLite file idempotently on reopen without attributing old snapshots", () => {
  const directory = mkdtempSync(join(tmpdir(), "battleai-coaching-"));
  const path = join(directory, "old.sqlite");
  const old = new Database(path);
  const legacySnapshot = JSON.stringify({ ...revised, results: [] });
  let migrated: Store | undefined;
  try {
    old.exec(`
      CREATE TABLE coaches (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, display_name TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE agents (coach_id TEXT PRIMARY KEY, persona TEXT NOT NULL, playbook TEXT NOT NULL, context TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE matches (id TEXT PRIMARY KEY, game_id TEXT NOT NULL, status TEXT NOT NULL, first_seat INTEGER,
        result TEXT NOT NULL DEFAULT '', winner_seat INTEGER, forfeit_seat INTEGER, forfeit_cause TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT);
      CREATE TABLE seats (match_id TEXT NOT NULL, seat INTEGER NOT NULL, coach_id TEXT NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY (match_id, seat));
      INSERT INTO coaches VALUES ('legacy', 'legacy@example.com', 'test', 'Legacy', '2026-01-01');
      INSERT INTO agents VALUES ('legacy', 'Patient', 'Check threats', 'Opening notes', '2026-01-02');
      INSERT INTO matches VALUES ('old', 'four', 'finished', 0, 'decided', 0, NULL, '', '2026-01-03', '2026-01-03', '2026-01-03');
    `);
    old.prepare("INSERT INTO seats VALUES ('old', 0, 'legacy', ?)").run(legacySnapshot);
    old.close();
    migrated = openStore(path);
    const versionId = migrated.getAgent("legacy").version_id;
    expect(migrated.getAgentVersion("legacy", versionId)).toEqual({
      id: versionId, coach_id: "legacy", version: 1, ...revised, created_at: "2026-01-02",
    });
    expect(migrated.getMatch("old")?.mode).toBe("ranked");
    expect(migrated.seats("old")[0].snapshot_json).toBe(legacySnapshot);
    expect(migrated.listAgentVersions("legacy")[0]).toMatchObject({ rankedPlayed: 0, practicePlayed: 0 });
    expect(migrated.rankings({ limit: 20, offset: 0 }).rows[0]).toMatchObject({ played: 1, wins: 1 });
    migrated.close();
    migrated = openStore(path);
    expect(migrated.getAgent("legacy").version_id).toBe(versionId);
    expect(migrated.countAgentVersions("legacy")).toBe(1);
    migrated.saveAgent("legacy", revised);
    expect(migrated.countAgentVersions("legacy")).toBe(1);
    migrated.saveAgent("legacy", empty);
    expect(migrated.listAgentVersions("legacy").map(row => row.version)).toEqual([2, 1]);
    migrated.close();
    migrated = openStore(path);
    expect(migrated.countAgentVersions("legacy")).toBe(2);
    expect(migrated.seats("old")[0].snapshot_json).toBe(legacySnapshot);
    expect(() => migrated!.db.prepare("UPDATE matches SET mode = 'invalid'").run()).toThrow();
    expect(() => migrated!.db.prepare("UPDATE agents SET version_id = -1").run()).toThrow();
  } finally {
    if (old.open) old.close();
    if (migrated?.db.open) migrated.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
