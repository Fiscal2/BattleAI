import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/http/app.ts";
import { openStore } from "../../src/store/db.ts";
import { gameById } from "../../src/rules/index.ts";
import type { GameId } from "../../src/rules/types.ts";
import type { Completer } from "../../src/match/runner.ts";

const games: GameId[] = ["tictactoe", "four", "checkers", "fleet"];
const original = { persona: "Original coach", playbook: "Original tactics", context: "coaching-tools-fixture" };
const placement = { ships: [
  { length: 5, cells: ["A1", "A2", "A3", "A4", "A5"] },
  { length: 4, cells: ["C1", "C2", "C3", "C4"] },
  { length: 3, cells: ["E1", "E2", "E3"] },
  { length: 3, cells: ["G1", "G2", "G3"] },
  { length: 2, cells: ["I1", "I2"] },
] };
const legalReply: Completer = async messages => {
  const prompt = messages.find(message => message.role === "user")!.content;
  const legal = /^legal: (.*)$/m.exec(prompt);
  return { content: JSON.stringify(legal ? JSON.parse(legal[1])[0] : placement) };
};
function setup(configured = false, responder: Completer = legalReply) {
  const store = openStore(":memory:");
  const coaches = ["Owner", "Opponent", "Foreign"].map((displayName, index) => store.createCoach({ email: `coaching-${index}@example.test`, displayName, passwordHash: "fixture" }));
  const cookies = coaches.map(coach => `session=${store.createSession(coach.id)}`);
  store.saveAgent(coaches[0].id, original);
  const complete = vi.fn(responder);
  const app = createApp({ store, env: configured ? { MODEL_BASE_URL: "http://not-contacted", MODEL_API_KEY: "fixture", MODEL_NAME: "fixture" } : {}, complete });
  const get = (url: string, cookie = cookies[0]) => app.inject({ url, headers: { cookie } });
  const post = (url: string, payload = {}, cookie = cookies[0]) => app.inject({ method: "POST", url, payload, headers: { cookie } });
  return { store, coaches, cookies, complete, get, post, close: async () => { await app.close(); store.close(); } };
}
function fields(html: string) {
  return Object.fromEntries([...html.matchAll(/<textarea\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)].map(match => [match[1], match[2]]));
}
function versionLinks(html: string) {
  return [...html.matchAll(/href="\/agent\/versions\/(\d+)"/g)].map(match => Number(match[1]));
}

// These tests exercise real HTTP handlers and their runner, with a disposable store
// and injected completions. No production model client or external API is used.
describe("coaching tools HTTP integration", () => {
  it.each(games)("loads %s as an editable draft without saving a revision", async game => {
    const f = setup();
    try {
      const saved = f.store.getAgent(f.coaches[0].id);
      const versions = f.store.listAgentVersions(f.coaches[0].id);
      const response = await f.get(`/agent?preset=${game}`);
      expect(response.statusCode).toBe(200);
      const draft = fields(response.body);
      expect(Object.keys(draft)).toEqual(["persona", "playbook", "context"]);
      expect(draft.playbook).toBeTruthy();
      expect(draft).not.toEqual(original);
      expect(f.store.getAgent(f.coaches[0].id)).toEqual(saved);
      expect(f.store.listAgentVersions(f.coaches[0].id)).toEqual(versions);
      expect(fields((await f.get("/agent")).body)).toEqual(original);
      expect(response.body).toContain('href="/agent/history"');
      // Saving customized text is explicit; a second unchanged save is a no-op.
      const edited = { ...original, playbook: `${game}: my own instructions` };
      expect((await f.post("/agent", edited)).headers.location).toBe("/agent?saved=1");
      expect(f.store.getAgent(f.coaches[0].id)).toMatchObject(edited);
      expect(f.store.countAgentVersions(f.coaches[0].id)).toBe(versions.length + 1);
      await f.post("/agent", edited);
      expect(f.store.countAgentVersions(f.coaches[0].id)).toBe(versions.length + 1);
    } finally { await f.close(); }
  });

  it("rejects invalid presets without changing saved coaching", async () => {
    const f = setup();
    try {
      const before = f.store.getAgent(f.coaches[0].id);
      for (const preset of ["chess", "", "tictactoe&preset=fleet"]) expect((await f.get(`/agent?preset=${preset}`)).statusCode).toBe(400);
      expect(f.store.getAgent(f.coaches[0].id)).toEqual(before);
    } finally { await f.close(); }
  });

  it("paginates private history in 20-version pages without duplicates or foreign revisions", async () => {
    const f = setup();
    try {
      for (let index = 0; index < 22; index++) await f.post("/agent", { ...original, playbook: `Revision ${index}` });
      const expected = f.store.listAgentVersions(f.coaches[0].id, 100).map(version => version.id);
      const foreign = f.store.getAgent(f.coaches[2].id).version_id;
      const first = await f.get("/agent/history");
      const second = await f.get("/agent/history?page=2");
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(versionLinks(first.body)).toEqual(expected.slice(0, 20));
      expect(versionLinks(second.body)).toEqual(expected.slice(20));
      expect(versionLinks(first.body)).not.toContain(foreign);
      expect(first.body).toContain('href="/agent/history?page=2"');
      for (const page of ["0", "-1", "1.5", "abc", "9007199254740992"]) expect((await f.get(`/agent/history?page=${page}`)).statusCode).toBe(400);
      expect((await f.get("/agent/history?page=3")).statusCode).toBe(404);
    } finally { await f.close(); }
  });

  it("restores a new revision while preserving source versions and existing match snapshots", async () => {
    const f = setup();
    try {
      const first = f.store.getAgent(f.coaches[0].id).version_id;
      const source = f.store.getAgentVersion(f.coaches[0].id, first);
      const match = f.store.createMatch(f.coaches[0].id, "tictactoe");
      f.store.joinMatch(match.id, f.coaches[1].id);
      const seats = f.store.seats(match.id);
      const events = f.store.events(match.id);
      expect(JSON.parse(seats[0].snapshot_json).versionId).toBe(first);
      await f.post("/agent", { ...original, persona: "Later coach" });
      const count = f.store.countAgentVersions(f.coaches[0].id);
      const detail = await f.get(`/agent/versions/${first}`);
      expect(detail.statusCode).toBe(200);
      expect(detail.body).toContain(original.persona);
      const restored = await f.post(`/agent/versions/${first}/restore`);
      expect(restored.statusCode).toBe(303);
      expect(restored.headers.location).toBe("/agent?saved=1");
      expect(f.store.getAgent(f.coaches[0].id)).toMatchObject(original);
      expect(f.store.getAgent(f.coaches[0].id).version_id).not.toBe(first);
      expect(f.store.countAgentVersions(f.coaches[0].id)).toBe(count + 1);
      await f.post(`/agent/versions/${first}/restore`);
      expect(f.store.countAgentVersions(f.coaches[0].id)).toBe(count + 1);
      expect(f.store.getAgentVersion(f.coaches[0].id, first)).toEqual(source);
      expect(f.store.seats(match.id)).toEqual(seats);
      expect(f.store.events(match.id)).toEqual(events);
      const next = f.store.createMatch(f.coaches[0].id, "four");
      f.store.joinMatch(next.id, f.coaches[1].id);
      expect(JSON.parse(f.store.seats(next.id)[0].snapshot_json).versionId).toBe(f.store.getAgent(f.coaches[0].id).version_id);
    } finally { await f.close(); }
  });

  it("protects history, details and restores from anonymous and foreign coaches", async () => {
    const f = setup();
    try {
      const id = f.store.getAgent(f.coaches[0].id).version_id;
      const before = f.coaches.map(coach => f.store.getAgent(coach.id));
      for (const path of ["/agent/history", `/agent/versions/${id}`]) {
        const response = await f.get(path, "");
        expect(response.statusCode).toBe(302);
        expect(response.headers.location).toBe("/login");
      }
      expect((await f.post(`/agent/versions/${id}/restore`, {}, "")).statusCode).toBe(401);
      expect([403, 404]).toContain((await f.get(`/agent/versions/${id}`, f.cookies[2])).statusCode);
      expect([403, 404]).toContain((await f.post(`/agent/versions/${id}/restore`, {}, f.cookies[2])).statusCode);
      expect((await f.get("/agent/versions/99999999")).statusCode).toBe(404);
      expect((await f.post("/agent/versions/99999999/restore")).statusCode).toBe(404);
      expect(f.coaches.map(coach => f.store.getAgent(coach.id))).toEqual(before);
    } finally { await f.close(); }
  });

  it("requires a model for practice but keeps default ranked creation available", async () => {
    const f = setup();
    try {
      expect((await f.post("/matches", { gameId: "tictactoe", mode: "practice" })).statusCode).toBe(409);
      expect(f.store.coachMatches(f.coaches[0].id)).toEqual([]);
      expect(f.complete).not.toHaveBeenCalled();
      const ranked = await f.post("/matches", { gameId: "tictactoe" });
      expect(ranked.statusCode).toBe(303);
      expect(f.store.getMatch(ranked.headers.location!.split("/").at(-1)!)).toMatchObject({ status: "waiting", mode: "ranked" });
      expect((await f.post("/matches", { gameId: "tictactoe", mode: "practice" }, "")).statusCode).toBe(401);
      expect((await f.post("/matches", { gameId: "chess", mode: "practice" })).statusCode).toBe(400);
    } finally { await f.close(); }
  });

  it.each(games)("completes real %s practice creation, replay, notes and rematch without bot provider calls", async gameId => {
    const f = setup(true);
    try {
      const saved = f.store.getAgent(f.coaches[0].id);
      const created = await f.post("/matches", { gameId, mode: "practice" });
      expect(created.statusCode).toBe(303);
      const path = created.headers.location!;
      const id = path.split("/").at(-1)!;
      await vi.waitFor(() => expect(f.store.getMatch(id)?.status).toBe("finished"), { timeout: 10_000, interval: 10 });
      const match = f.store.getMatch(id)!;
      expect(match).toMatchObject({ mode: "practice", game_id: gameId, forfeit_cause: "" });
      expect(["decided", "draw"]).toContain(match.result);
      expect(f.store.seats(id).map(seat => seat.seat)).toEqual([0, 1]);
      expect(f.store.seats(id)[0].coach_id).toBe(f.coaches[0].id);
      const events = f.store.parsedEvents(id);
      const actions = events.filter(event => event.type === "action");
      expect(actions.some(event => event.payload.seat === 1)).toBe(true);
      expect(f.complete).toHaveBeenCalledTimes(actions.filter(event => event.payload.seat === 0).length);
      for (const [messages] of f.complete.mock.calls) expect(messages[1].content).toMatch(/^seat: 0$/m);
      // Replay the actual persisted transcript and validate every recorded action.
      const game = gameById(gameId)!;
      let state = game.start(match.first_seat!);
      for (const event of actions) {
        expect(event.payload.seat).toBe(game.turn(state));
        expect(game.validate(state, game.turn(state), event.payload.action)).toBe("ok");
        state = game.apply(state, event.payload.action);
      }
      const outcome = game.outcome(state);
      expect(outcome).not.toBe("ongoing");
      expect(match.winner_seat).toBe(outcome === "draw" ? null : (outcome as { winner: number }).winner);
      expect(events.filter(event => event.type === "result")).toHaveLength(1);
      expect(f.store.rankings({ limit: 50, offset: 0 })).toEqual({ rows: [], total: 0 });
      const result = f.store.listAgentVersions(f.coaches[0].id).find(version => version.id === saved.version_id)!;
      expect(result).toMatchObject({ rankedPlayed: 0, practicePlayed: 1 });
      const replay = await f.get(path);
      expect(replay.body).toContain(`href="${path}/coaching"`);
      const notes = await f.get(`${path}/coaching`);
      expect(notes.statusCode).toBe(200);
      expect(notes.body).toContain("Coaching notes");
      expect(notes.body).toContain('href="/agent"');
      expect(f.store.getAgent(f.coaches[0].id)).toEqual(saved);
      expect(f.store.parsedEvents(id)).toEqual(events);
      expect(f.store.countAgentVersions(f.coaches[0].id)).toBe(2);
      const rematch = await f.post(`${path}/rematch`);
      expect(rematch.statusCode).toBe(303);
      const nextId = rematch.headers.location!.split("/").at(-1)!;
      expect(nextId).not.toBe(id);
      await vi.waitFor(() => expect(f.store.getMatch(nextId)?.status).toBe("finished"), { timeout: 10_000, interval: 10 });
      expect(f.store.getMatch(nextId)).toMatchObject({ mode: "practice", game_id: gameId, forfeit_cause: "" });
    } finally { await f.close(); }
  }, 15_000);

  it("restricts notes to finished-match participants and links observations to recorded sequences", async () => {
    const f = setup();
    try {
      const match = f.store.createMatch(f.coaches[0].id, "tictactoe");
      expect((await f.get(`/matches/${match.id}/coaching`)).statusCode).toBe(409);
      f.store.joinMatch(match.id, f.coaches[1].id);
      expect((await f.get(`/matches/${match.id}/coaching`)).statusCode).toBe(409);
      const game = gameById("tictactoe")!;
      let state = game.start(f.store.getMatch(match.id)!.first_seat!);
      for (const cell of ["r1c1", "r2c1", "r1c2", "r2c2", "r3c3", "r2c3"]) {
        const action = { cell };
        expect(game.validate(state, game.turn(state), action)).toBe("ok");
        f.store.appendEvent(match.id, "action", { seat: game.turn(state), action });
        state = game.apply(state, action);
      }
      const outcome = game.outcome(state) as { winner: 0 | 1 };
      f.store.finishMatch({ matchId: match.id, result: "decided", winnerSeat: outcome.winner });
      const before = f.store.getAgent(f.coaches[0].id);
      const citedActions = new Set<number>();
      for (const cookie of f.cookies.slice(0, 2)) {
        const response = await f.get(`/matches/${match.id}/coaching`, cookie);
        expect(response.statusCode).toBe(200);
        const links = [...response.body.matchAll(/\?seq=(\d+)#replay-controls/g)].map(link => Number(link[1]));
        expect(links.length).toBeGreaterThan(0);
        for (const seq of links) {
          const event = f.store.parsedEvents(match.id).find(event => event.seq === seq);
          expect(["action", "result"]).toContain(event?.type);
          if (event?.type === "action") citedActions.add(seq);
        }
      }
      expect(citedActions.has(7)).toBe(true); // r3c3 missed the available r1c3 win.
      expect((await f.get(`/matches/${match.id}/coaching`, f.cookies[2])).statusCode).toBe(403);
      expect((await f.get(`/matches/${match.id}/coaching`, "")).headers.location).toBe("/login");
      expect((await f.get("/matches/missing/coaching")).statusCode).toBe(404);
      expect((await f.get(`/matches/${match.id}`, f.cookies[2])).body).not.toContain(`href="/matches/${match.id}/coaching"`);
      expect(f.store.getAgent(f.coaches[0].id)).toEqual(before);
      expect(f.complete).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it("shows provider-failure notes without an extra completion or agent edit", async () => {
    const f = setup(true, async () => ({ error: "fixture provider unavailable" }));
    try {
      const before = f.store.getAgent(f.coaches[0].id);
      const created = await f.post("/matches", { gameId: "tictactoe", mode: "practice" });
      expect(created.statusCode).toBe(303);
      const path = created.headers.location!;
      const id = path.split("/").at(-1)!;
      await vi.waitFor(() => expect(f.store.getMatch(id)?.status).toBe("finished"));
      expect(f.store.getMatch(id)).toMatchObject({ result: "forfeit", forfeit_cause: "model_error", forfeit_seat: 0 });
      const calls = f.complete.mock.calls.length;
      const notes = await f.get(`${path}/coaching`);
      expect(notes.statusCode).toBe(200);
      expect(notes.body).toMatch(/provider|model/i);
      expect(notes.body).not.toContain("fixture provider unavailable");
      expect(f.complete).toHaveBeenCalledTimes(calls);
      expect(f.store.getAgent(f.coaches[0].id)).toEqual(before);
    } finally { await f.close(); }
  });
});
