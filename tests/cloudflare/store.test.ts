import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { storeFixture } from "./store-fixture.ts";
import { PRACTICE_COACH_ID, PRACTICE_NAME } from "../../src/store/contract.ts";

const empty = { persona: "", playbook: "", context: "" };
const revised = { persona: "Patient", playbook: "Check threats", context: "Opening notes" };

describe(`D1 storage (${process.env.STORE_MINIFLARE_MODULE ? "local D1" : "SQLite facade"})`, () => {
  let fixture: Awaited<ReturnType<typeof storeFixture>>;
  let store: Awaited<ReturnType<typeof storeFixture>>["store"];
  let number = 0;
  beforeEach(async () => { fixture = await storeFixture(); store = fixture.store; number = 0; });
  afterEach(async () => { await fixture?.close(); });
  const coach = (name = "Coach") => store.createCoach({ email: `coach-${++number}@example.com`, displayName: name, passwordHash: "test" });
  async function ranked(host: string, guest: string) {
    const match = await store.createMatch(host, "four");
    expect(await store.joinMatch(match.id, guest)).toEqual({ ok: true });
    return match;
  }
  async function rows(sql: string) { return (await fixture.binding.prepare(sql).all()).results; }

  it("starts empty and preserves coach normalization, session entropy and missing reads", async () => {
    expect(await rows("SELECT COUNT(*) AS n FROM coaches")).toEqual([{ n: 0 }]);
    const me = await store.createCoach({ email: "  USER@Example.COM ", displayName: "  User  ", passwordHash: "hash" });
    expect(me).toMatchObject({ email: "user@example.com", display_name: "User", password_hash: "hash" });
    expect(await store.coachByEmail(" USER@example.com ")).toEqual(me);
    expect(await store.coachById(me.id)).toEqual(me);
    const session = await store.createSession(me.id);
    expect(session).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await store.createSession(me.id)).not.toBe(session);
    expect(await store.coachForSession(session)).toEqual(me);
    await store.deleteSession(session);
    expect(await store.coachForSession(session)).toBeUndefined();
    expect(await store.coachById("missing")).toBeUndefined();
    expect(await store.getAgent("missing")).toBeUndefined();
    expect(await store.getMatch("missing")).toBeUndefined();
    expect(await store.snapshotFor("missing")).toEqual({ ...empty, results: [] });
    await expect(store.createCoach({ email: "user@example.com", displayName: "Duplicate", passwordHash: "test" })).rejects.toThrow();
    expect(await rows("SELECT COUNT(*) AS n FROM agent_versions")).toEqual([{ n: 1 }]);
  });

  it("serializes concurrent version saves, skips no-ops and restores only owned versions", async () => {
    const me = await coach();
    const other = await coach();
    const initial = await store.getAgent(me.id);
    await Promise.all(Array.from({ length: 6 }, () => store.saveAgent(me.id, revised)));
    expect(await store.countAgentVersions(me.id)).toBe(2);
    await Promise.all(Array.from({ length: 5 }, (_, i) => store.saveAgent(me.id, { ...revised, context: `revision ${i}` })));
    expect((await store.listAgentVersions(me.id)).map(v => v.version)).toEqual([7, 6, 5, 4, 3, 2, 1]);
    expect(await store.getAgentVersion(other.id, initial.version_id)).toBeUndefined();
    expect(await store.getAgentVersion("' OR 1=1 --", initial.version_id)).toBeUndefined();
    expect(await store.restoreAgentVersion(other.id, initial.version_id)).toBe(false);
    expect(await store.restoreAgentVersion(me.id, -1)).toBe(false);
    await Promise.all(Array.from({ length: 5 }, () => store.restoreAgentVersion(me.id, initial.version_id)));
    expect(await store.countAgentVersions(me.id)).toBe(8);
    expect(await store.getAgent(me.id)).toMatchObject(empty);
    expect(await store.getAgentVersion(me.id, initial.version_id)).toMatchObject({ version: 1, ...empty });
    expect((await store.listAgentVersions(me.id, 2, 2)).map(v => v.version)).toEqual([6, 5]);
    await store.saveAgent("missing", revised);
    expect(await store.countAgentVersions("missing")).toBe(0);
  });

  it("chooses one concurrent join winner and never lets losers replace frozen snapshots", async () => {
    const host = await coach("Host");
    const guests = await Promise.all([coach("First"), coach("Second"), coach("Third")]);
    const match = await store.createMatch(host.id, "four");
    expect((await store.seats(match.id))[0].snapshot_json).toBe("{}");
    expect(await store.joinMatch("missing", guests[0].id)).toEqual({ ok: false, error: "Match not found." });
    expect(await store.joinMatch(match.id, host.id)).toEqual({ ok: false, error: "You are already in this match." });
    await store.saveAgent(host.id, revised);
    const expected = await store.snapshotFor(host.id);
    const attempts = await Promise.all(guests.map(guest => store.joinMatch(match.id, guest.id)));
    expect(attempts.filter(result => result.ok)).toHaveLength(1);
    expect(attempts.filter(result => !result.ok)).toEqual([
      { ok: false, error: "Match is not open." }, { ok: false, error: "Match is not open." },
    ]);
    const frozen = await store.seats(match.id);
    expect(frozen).toHaveLength(2);
    expect(JSON.parse(frozen[0].snapshot_json)).toEqual(expected);
    expect(frozen[1].coach_id).toBe(guests[attempts.findIndex(result => result.ok)].id);
    await store.saveAgent(host.id, empty);
    await store.joinMatch(match.id, guests[0].id);
    expect(await store.seats(match.id)).toEqual(frozen);
    expect((await store.events(match.id)).map(e => e.seq)).toEqual([1, 2]);
  });

  it("allocates action sequences at write time and finishes once even with conflicting retries", async () => {
    const match = await ranked((await coach()).id, (await coach()).id);
    const actions = await Promise.all(Array.from({ length: 8 }, (_, i) => store.appendEvent(match.id, "action", { action: { column: i } })));
    expect(actions.map(e => e.seq).sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
    const finishes = await Promise.all([
      store.finishMatch({ matchId: match.id, result: "decided", winnerSeat: 0 }),
      store.finishMatch({ matchId: match.id, result: "draw", winnerSeat: null }),
    ]);
    const first = finishes[0];
    expect(finishes[1]).toEqual(first);
    const ended = await store.getMatch(match.id);
    const retries = await Promise.all(Array.from({ length: 6 }, () => store.finishMatch({ matchId: match.id, result: "draw", winnerSeat: null })));
    expect(retries).toEqual(Array(6).fill(first));
    expect(await store.getMatch(match.id)).toEqual(ended);
    expect((await store.parsedEvents(match.id)).filter(e => e.type === "result")).toEqual([
      { ...first, payload: JSON.parse(first.payload_json) },
    ]);
    expect(ended).toMatchObject({ result: JSON.parse(first.payload_json).result, winner_seat: JSON.parse(first.payload_json).winnerSeat });
    expect(await store.activeMatchIds()).not.toContain(match.id);
    await expect(store.finishMatch({ matchId: "missing", result: "draw", winnerSeat: null })).rejects.toThrow("Match is not active.");
    const waiting = await store.createMatch((await coach()).id, "four");
    await expect(store.finishMatch({ matchId: waiting.id, result: "draw", winnerSeat: null })).rejects.toThrow("Match is not active.");
    expect((await store.events(waiting.id))).toHaveLength(1);
  });

  it("preserves practice snapshots, record lines, version attribution and ranked-only public summaries", async () => {
    const me = await coach("Human");
    const other = await coach("Other, name");
    await store.saveAgent(me.id, revised);
    const version = (await store.getAgent(me.id)).version_id;
    const match = await ranked(me.id, other.id);
    await store.finishMatch({ matchId: match.id, result: "forfeit", winnerSeat: 1, forfeitSeat: 0, forfeitCause: "invalid_action" });
    const practice = await store.createPracticeMatch(me.id, "fleet");
    expect(practice).toMatchObject({ mode: "practice", status: "active", game_id: "fleet", ended_at: null });
    expect([0, 1]).toContain(practice.first_seat);
    expect(practice.started_at).toBe(practice.created_at);
    const seats = await store.seats(practice.id);
    expect(JSON.parse(seats[0].snapshot_json)).toEqual({ ...revised, versionId: version, results: ["Demo: four, Other, name, loss invalid_action"] });
    expect(seats[1].coach_id).toBe(PRACTICE_COACH_ID);
    expect(JSON.parse(seats[1].snapshot_json)).toMatchObject({ persona: expect.stringContaining("Deterministic"), results: [] });
    expect(await store.coachById(PRACTICE_COACH_ID)).toBeUndefined();
    expect((await store.parsedEvents(practice.id)).map(e => e.payload.displayName)).toEqual(["Human", PRACTICE_NAME]);
    await store.saveAgent(me.id, empty);
    await store.finishMatch({ matchId: practice.id, result: "draw", winnerSeat: null });
    expect(await store.seats(practice.id)).toEqual(seats);
    expect(await store.listAgentVersions(me.id)).toEqual([
      expect.objectContaining({ rankedPlayed: 0, practicePlayed: 0 }),
      expect.objectContaining({ id: version, rankedPlayed: 1, rankedLosses: 1, practicePlayed: 1, practiceDraws: 1 }),
      expect.objectContaining({ rankedPlayed: 0, practicePlayed: 0 }),
    ]);
    expect((await store.record(me.id)).map(row => row.line)).toContain("Demo practice: fleet, Practice opponent, draw");
    expect((await store.record(me.id)).find(row => row.match.id === practice.id)?.opponent).toBe(PRACTICE_NAME);
    expect((await store.rankings({ limit: 20, offset: 0 })).rows).toEqual([
      { coachId: other.id, displayName: "Other, name", played: 1, wins: 1, losses: 0, draws: 0, forfeits: 0, rank: 1 },
      { coachId: me.id, displayName: "Human", played: 1, wins: 0, losses: 1, draws: 0, forfeits: 1, rank: 2 },
    ]);
    expect(await store.rankings({ gameId: "fleet", limit: 20, offset: 0 })).toEqual({ rows: [], total: 0 });
    expect(await store.rankings({ gameId: "four", limit: 0, offset: 0 })).toEqual({ rows: [], total: 2 });
    const discovery = await store.coachMatches(me.id);
    expect(discovery).toHaveLength(2);
    expect(discovery.find(row => row.id === practice.id)).toMatchObject({ mode: "practice", opponentName: PRACTICE_NAME });
    expect(JSON.stringify(discovery)).not.toMatch(/password_hash|persona|playbook|snapshot_json|email/);
    expect(await store.coachMatches("' OR 1=1 --")).toEqual([]);
    for (const id of ["missing", PRACTICE_COACH_ID]) await expect(store.createPracticeMatch(id, "four")).rejects.toThrow("Coach not found.");
  });

  it("joins with ten recent results per coach in five statements, with ordered result text", async () => {
    const host = await coach("Host");
    const guest = await coach("Guest");
    const games = Array.from({ length: 12 }, (_, i) => (["four", "fleet", "checkers", "tictactoe"] as const)[i % 4]);
    for (let i = 0; i < 12; i++) {
      const match = await store.createMatch(host.id, games[i]);
      await store.joinMatch(match.id, guest.id);
      await store.finishMatch({ matchId: match.id, result: "forfeit", winnerSeat: 1, forfeitSeat: 0, forfeitCause: "model_error" });
      await fixture.execute(`UPDATE matches SET ended_at = '2026-01-${String(i + 1).padStart(2, "0")}' WHERE id = '${match.id}'`);
    }
    const match = await store.createMatch(host.id, "four");
    fixture.resetQueryCount();
    expect(await store.joinMatch(match.id, guest.id)).toEqual({ ok: true });
    expect(fixture.queryCount()).toBe(5);
    expect(fixture.queryCount()).toBeLessThan(50);
    const seats = await store.seats(match.id);
    expect(JSON.parse(seats[0].snapshot_json).results).toEqual(games.slice(2).reverse().map(game => `Demo: ${game}, Guest, loss model_error`));
    expect(JSON.parse(seats[1].snapshot_json).results).toEqual(games.slice(2).reverse().map(game => `Demo: ${game}, Host, win`));
    fixture.resetQueryCount();
    expect((await store.snapshotFor(host.id)).results).toHaveLength(10);
    expect(fixture.queryCount()).toBe(1);
    fixture.resetQueryCount();
    expect(await store.record(host.id)).toHaveLength(12);
    expect(fixture.queryCount()).toBe(1);
  });

  it("ranks ties across pages and filters the population before computing ranks", async () => {
    expect(await store.rankings({ limit: 20, offset: 0 })).toEqual({ rows: [], total: 0 });
    const opponent = await coach("Opponent");
    const tied = [await coach("same"), await coach("Same"), await coach("same")];
    for (const winner of tied) {
      const match = await ranked(winner.id, opponent.id);
      await store.finishMatch({ matchId: match.id, result: "decided", winnerSeat: 0 });
    }
    const expected = [...tied].sort((a, b) => a.id < b.id ? -1 : 1).map(c => c.id);
    const ranking = await store.rankings({ limit: 20, offset: 0 });
    expect(ranking.total).toBe(4);
    expect(ranking.rows.map(row => row.coachId)).toEqual([...expected, opponent.id]);
    expect(ranking.rows.map(row => row.rank)).toEqual([1, 1, 1, 4]);
    expect(await store.rankings({ gameId: "four", limit: 1, offset: 1 })).toEqual({ rows: [ranking.rows[1]], total: 4 });
    expect(await store.rankings({ gameId: "fleet", limit: 20, offset: 0 })).toEqual({ rows: [], total: 0 });
    expect(await store.rankings({ limit: 20, offset: 4 })).toEqual({ rows: [], total: 4 });
  });

  it("discovers only owned matches in active/waiting/finished order without changing finished records", async () => {
    const me = await coach("Me");
    const other = await coach("Other");
    const finished = await ranked(other.id, me.id);
    await store.finishMatch({ matchId: finished.id, result: "draw", winnerSeat: null });
    const active = await ranked(me.id, other.id);
    const waiting = await store.createMatch(me.id, "fleet");
    await store.createMatch((await coach("Unrelated")).id, "four");
    const discovery = await store.coachMatches(me.id);
    expect(discovery.map(row => row.id)).toEqual([active.id, waiting.id, finished.id]);
    expect(discovery[0]).toMatchObject({ mySeat: 0, opponentName: "Other" });
    expect(discovery[1]).toMatchObject({ opponentName: null, winnerSeat: null, startedAt: null, endedAt: null });
    expect(discovery[2]).toMatchObject({ mySeat: 1, opponentName: "Other", result: "draw" });
    expect((await store.record(me.id)).map(row => row.line)).toEqual(["Demo: four, Other, draw"]);
    expect(await store.coachMatches("missing")).toEqual([]);
  });

  it.each(["createCoach", "saveAgent", "restoreAgentVersion", "createMatch", "createPracticeMatch", "joinMatch", "finishMatch"] as const)
    ("rolls back all dependent writes when %s fails mid-batch", async method => {
      const host = await coach();
      const guest = await coach();
      const version = (await store.getAgent(host.id)).version_id;
      await store.saveAgent(host.id, revised);
      const match = await store.createMatch(host.id, "four");
      if (method === "finishMatch") await store.joinMatch(match.id, guest.id);
      const before = await rows(`SELECT (SELECT COUNT(*) FROM coaches) AS coaches, (SELECT COUNT(*) FROM agents) AS agents,
        (SELECT COUNT(*) FROM agent_versions) AS versions, (SELECT COUNT(*) FROM matches) AS matches,
        (SELECT COUNT(*) FROM seats) AS seats, (SELECT COUNT(*) FROM events) AS events`);
      const originalMatch = await store.getMatch(match.id);
      const originalSeats = await store.seats(match.id);
      const originalAgent = await store.getAgent(host.id);
      const target = method === "createCoach" ? "INSERT ON agents"
        : method === "saveAgent" || method === "restoreAgentVersion" ? "UPDATE ON agents" : "INSERT ON events";
      await fixture.execute(`CREATE TRIGGER reject_write BEFORE ${target} BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
      const invoke = {
        createCoach: () => coach(), saveAgent: () => store.saveAgent(host.id, empty),
        restoreAgentVersion: () => store.restoreAgentVersion(host.id, version),
        createMatch: () => store.createMatch(host.id, "four"),
        createPracticeMatch: () => store.createPracticeMatch(host.id, "four"),
        joinMatch: () => store.joinMatch(match.id, guest.id),
        finishMatch: () => store.finishMatch({ matchId: match.id, result: "draw", winnerSeat: null }),
      }[method];
      await expect(invoke()).rejects.toThrow("test failure");
      expect(await rows(`SELECT (SELECT COUNT(*) FROM coaches) AS coaches, (SELECT COUNT(*) FROM agents) AS agents,
        (SELECT COUNT(*) FROM agent_versions) AS versions, (SELECT COUNT(*) FROM matches) AS matches,
        (SELECT COUNT(*) FROM seats) AS seats, (SELECT COUNT(*) FROM events) AS events`)).toEqual(before);
      expect(await store.getMatch(match.id)).toEqual(originalMatch);
      expect(await store.seats(match.id)).toEqual(originalSeats);
      expect(await store.getAgent(host.id)).toEqual(originalAgent);
    });

  it("atomically caps each coach at three pending matches across create, practice and join", async () => {
    const me = await coach();
    const opponent = await coach();
    const attempts = await Promise.allSettled(Array.from({ length: 5 }, () => store.createPracticeMatch(me.id, "four")));
    expect(attempts.filter(r => r.status === "fulfilled")).toHaveLength(3);
    expect(attempts.filter(r => r.status === "rejected")).toHaveLength(2);
    expect(await rows("SELECT COUNT(*) AS n FROM matches")).toEqual([{ n: 3 }]);
    expect(await rows("SELECT COUNT(*) AS n FROM seats")).toEqual([{ n: 6 }]);
    await expect(store.createMatch(me.id, "four")).rejects.toThrow("Demo pending match limit reached.");
    const waiting = await store.createMatch(opponent.id, "four");
    await expect(store.joinMatch(waiting.id, me.id)).rejects.toThrow("Demo pending match limit reached.");
    expect((await store.seats(waiting.id))[0].snapshot_json).toBe("{}");
    expect((await store.getMatch(waiting.id))?.status).toBe("waiting");
    const finished = (await store.activeMatchIds())[0];
    await store.finishMatch({ matchId: finished, result: "draw", winnerSeat: null });
    expect(await store.joinMatch(waiting.id, me.id)).toEqual({ ok: true });
  });

  it("caps global active matches at twenty on insert and activation, then frees capacity on finish", async () => {
    const coaches = await Promise.all(Array.from({ length: 22 }, () => coach()));
    const attempts = await Promise.allSettled(coaches.slice(0, 21).map(c => store.createPracticeMatch(c.id, "four")));
    expect(attempts.filter(r => r.status === "fulfilled")).toHaveLength(20);
    expect(attempts.filter(r => r.status === "rejected")).toHaveLength(1);
    expect(await store.activeMatchIds()).toHaveLength(20);
    expect(await rows("SELECT COUNT(*) AS n FROM matches")).toEqual([{ n: 20 }]);
    const waiting = await store.createMatch(coaches[21].id, "four");
    await expect(store.joinMatch(waiting.id, coaches[20].id)).rejects.toThrow("Demo active match limit reached. Try again after a match finishes.");
    expect((await store.getMatch(waiting.id))?.status).toBe("waiting");
    expect((await store.seats(waiting.id))).toHaveLength(1);
    expect((await store.seats(waiting.id))[0].snapshot_json).toBe("{}");
    expect((await store.events(waiting.id))).toHaveLength(1);
    await store.finishMatch({ matchId: (await store.activeMatchIds())[0], result: "draw", winnerSeat: null });
    expect(await store.joinMatch(waiting.id, coaches[20].id)).toEqual({ ok: true });
    expect(await store.activeMatchIds()).toHaveLength(20);
  });
});
