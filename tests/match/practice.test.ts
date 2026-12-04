import { afterEach, describe, expect, it, vi } from "vitest";
import { choosePracticeAction } from "../../src/match/practice.ts";
import { playTurn } from "../../src/match/runner.ts";
import { checkers, setup } from "../../src/rules/checkers.ts";
import { fleet } from "../../src/rules/fleet.ts";
import { fold, games } from "../../src/rules/index.ts";
import type { FleetView, GameId, Seat } from "../../src/rules/types.ts";
import type { ChatMessage, Completion } from "../../src/model/client.ts";
import { openStore } from "../../src/store/db.ts";

const gameIds: GameId[] = ["tictactoe", "four", "checkers", "fleet"];
const stores: ReturnType<typeof openStore>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
});

function matchInput(gameId: GameId, firstSeat: Seat, mode: "practice" | "ranked" = "practice") {
  const store = openStore(":memory:");
  stores.push(store);
  const human = store.createCoach({ email: "human@example.com", displayName: "Human", passwordHash: "x" });
  const match = mode === "practice" ? store.createPracticeMatch(human.id, gameId) : store.createMatch(human.id, gameId);
  if (mode === "ranked") {
    const opponent = store.createCoach({ email: "opponent@example.com", displayName: "Opponent", passwordHash: "x" });
    store.joinMatch(match.id, opponent.id);
  }
  store.db.prepare("UPDATE matches SET first_seat = ? WHERE id = ?").run(firstSeat, match.id);
  return { store, matchId: match.id, game: games[gameId] };
}

function seeded(seed: number) {
  return (length: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % length;
  };
}

describe("practice baseline", () => {
  it.each(gameIds)("plays legal %s games to completion with either starting seat", (id) => {
    const game = games[id];
    for (const first of [0, 1] as const) {
      for (const seed of [1, 42, 2026]) {
        const pick = seeded(seed);
        let state = game.start(first);
        let turns = 0;
        while (game.outcome(state) === "ongoing" && turns < 1000) {
          const seat = game.turn(state);
          const legal = game.legalActions(state, seat);
          const observation = game.view(state, seat);
          const before = JSON.stringify({ observation, legal });
          const action = seat === 1 || legal === null
            ? choosePracticeAction(id, observation, legal)
            : legal[pick(legal.length)];
          expect(game.validate(state, seat, action)).toBe("ok");
          if (legal !== null) expect(legal).toContainEqual(action);
          expect(JSON.stringify({ observation, legal })).toBe(before);
          state = game.apply(state, action);
          turns += 1;
        }
        expect(game.outcome(state)).not.toBe("ongoing");
      }
    }
  });

  it.each([0, 1] as const)("takes wins before blocks and blocks threats when seat %i starts", (first) => {
    for (const [id, moves, winning, blocking] of [
      ["tictactoe", ["r1c1", "r2c1", "r1c2", "r2c2"].map((cell) => ({ cell })), { cell: "r1c3" }, { cell: "r1c3" }],
      ["four", [1, 7, 2, 7, 3, 7].map((column) => ({ column })), { column: 4 }, { column: 4 }],
    ] as const) {
      const game = games[id];
      let state = game.start(first);
      for (const action of moves.slice(0, -1)) state = game.apply(state, action);
      let seat = game.turn(state);
      expect(choosePracticeAction(id, game.view(state, seat), game.legalActions(state, seat))).toEqual(blocking);
      state = game.apply(state, moves.at(-1));
      seat = game.turn(state);
      const action = choosePracticeAction(id, game.view(state, seat), game.legalActions(state, seat));
      expect(action).toEqual(winning);
      expect(game.outcome(game.apply(state, action))).toEqual({ winner: seat });
    }
  });

  it("uses complete legal checkers captures", () => {
    const state = setup({ turn: "red", pieces: { 9: "red-man", 14: "white-man", 23: "white-man" } });
    const legal = checkers.legalActions(state, 0);
    const action = choosePracticeAction("checkers", checkers.view(state, 0), legal);
    expect(action).toEqual({ path: [9, 18, 27] });
    expect(checkers.validate(state, 0, action)).toBe("ok");
    expect(checkers.outcome(checkers.apply(state, action))).toEqual({ winner: 0 });
  });

  it("targets only its own revealed Fleet hits and never reads ships or private state", () => {
    const observation = {
      turn: 1,
      shots: [{ seat: 0, cell: "A1", hit: true }, { seat: 1, cell: "F5", hit: true }],
      get ships() { throw new Error("ship information must not be read"); },
      get fleets() { throw new Error("private state must not be read"); },
    };
    const legal = [{ cell: "B1" }, { cell: "F6" }, { cell: "J10" }];
    expect(choosePracticeAction("fleet", observation, legal)).toEqual({ cell: "F6" });
    expect(choosePracticeAction("fleet", observation, [])).toBeNull();
  });

  it("hunts, exhausts legal shots, and does not use placement information", () => {
    const observation = { turn: 1, shots: [{ seat: 0, cell: "F4", hit: true }] };
    expect(choosePracticeAction("fleet", observation, [{ cell: "F5" }, { cell: "A1" }])).toEqual({ cell: "A1" });
    expect(choosePracticeAction("fleet", observation, [{ cell: "B1" }])).toEqual({ cell: "B1" });
    const placement = choosePracticeAction("fleet", null, null);
    let state = fleet.start(1);
    expect(fleet.validate(state, 0, placement)).toBe("ok");
    state = fleet.apply(state, placement);
    expect(fleet.validate(state, 1, choosePracticeAction("fleet", null, null))).toBe("ok");
  });

  it("makes identical Fleet decisions for different unrevealed enemy layouts", () => {
    const placement = choosePracticeAction("fleet", null, null) as { ships: Array<{ length: number; cells: string[] }> };
    const mirrored = { ships: placement.ships.map((ship) => ({
      length: ship.length,
      cells: ship.cells.map((cell) => `${String.fromCharCode(74 - (cell.charCodeAt(0) - 65))}${cell.slice(1)}`),
    })) };
    const states = [placement, mirrored].map((enemy) => fleet.apply(fleet.apply(fleet.start(1), enemy), placement));
    const observations = states.map((state) => fleet.view(state, 1) as FleetView);
    expect(observations[0]).toEqual(observations[1]);
    expect(choosePracticeAction("fleet", observations[0], fleet.legalActions(states[0], 1)))
      .toEqual(choosePracticeAction("fleet", observations[1], fleet.legalActions(states[1], 1)));
  });
});

describe("practice runner", () => {
  it.each(gameIds)("persists a complete %s match and calls the provider only for the human", async (id) => {
    for (const first of [0, 1] as const) {
      const input = matchInput(id, first);
      const pick = seeded(42);
      const complete = vi.fn(async (messages: ChatMessage[]): Promise<Completion> => {
        const prompt = messages[1].content as string;
        expect(prompt).toContain("seat: 0\n");
        const state = fold(input.game, first, input.store.parsedEvents(input.matchId));
        expect(input.game.turn(state)).toBe(0);
        const legal = input.game.legalActions(state, 0);
        const action = legal === null ? choosePracticeAction(id, null, null) : legal[pick(legal.length)];
        return { content: JSON.stringify(action) };
      });
      let status: "continue" | "finished" = "continue";
      for (let turns = 0; status === "continue" && turns < 1000; turns++) {
        const state = fold(input.game, first, input.store.parsedEvents(input.matchId));
        const seat = input.game.turn(state);
        const calls = complete.mock.calls.length;
        status = await playTurn({ ...input, complete });
        expect(complete.mock.calls.length - calls).toBe(seat === 0 ? 1 : 0);
      }
      expect(status).toBe("finished");
      const events = input.store.parsedEvents(input.matchId);
      const actions = events.filter((event) => event.type === "action");
      expect(complete).toHaveBeenCalledTimes(actions.filter((event) => event.payload.seat === 0).length);
      expect(actions.some((event) => event.payload.seat === 1)).toBe(true);
      expect(events.filter((event) => event.type === "result")).toHaveLength(1);
      const final = fold(input.game, first, events);
      const outcome = input.game.outcome(final);
      expect(outcome).not.toBe("ongoing");
      expect(input.store.getMatch(input.matchId)).toMatchObject({
        status: "finished", result: outcome === "draw" ? "draw" : "decided", forfeit_cause: "",
      });
      await playTurn({ ...input, complete });
      expect(input.store.parsedEvents(input.matchId)).toEqual(events);
    }
  });

  it("keeps ranked seat 1 on the provider path", async () => {
    const input = matchInput("tictactoe", 1, "ranked");
    const complete = vi.fn(async () => ({ content: '{"cell":"r1c1"}' }));
    expect(await playTurn({ ...input, complete })).toBe("continue");
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it.each([
    { replies: [{ error: "offline" }, { error: "offline" }], cause: "model_error" },
    { replies: [{ content: "bad" }, { content: "bad" }, { content: "bad" }], cause: "invalid_action" },
  ])("preserves human $cause forfeits", async ({ replies, cause }) => {
    const input = matchInput("tictactoe", 0);
    const complete = vi.fn(async (): Promise<Completion> => replies[complete.mock.calls.length - 1]);
    expect(await playTurn({ ...input, complete })).toBe("finished");
    expect(complete).toHaveBeenCalledTimes(replies.length);
    expect(input.store.getMatch(input.matchId)).toMatchObject({
      result: "forfeit", forfeit_seat: 0, winner_seat: 1, forfeit_cause: cause,
    });
  });

  it("recovers from human provider and invalid replies with the existing feedback", async () => {
    const input = matchInput("tictactoe", 0);
    const replies: Completion[] = [{ error: "offline" }, { content: "bad" }, { content: '{"cell":"r1c1"}' }];
    const complete = vi.fn(async (_messages: ChatMessage[]): Promise<Completion> => replies[complete.mock.calls.length - 1]);
    expect(await playTurn({ ...input, complete })).toBe("continue");
    expect(complete).toHaveBeenCalledTimes(3);
    expect(complete.mock.calls[2][0].at(-1)).toEqual({ role: "user", content: "Reply is not a JSON object." });
    const events = input.store.parsedEvents(input.matchId).filter((event) => event.type === "action");
    expect(events.map((event) => event.payload)).toEqual([{ seat: 0, action: { cell: "r1c1" } }]);
    expect(await playTurn({ ...input, complete })).toBe("continue");
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it("validates bot actions through the same bounded invalid-action path", async () => {
    const input = matchInput("tictactoe", 1);
    const validate = vi.fn(() => "rejected by rules");
    const complete = vi.fn(async () => ({ content: '{"cell":"r1c1"}' }));
    expect(await playTurn({ ...input, game: { ...input.game, validate }, complete })).toBe("finished");
    expect(validate).toHaveBeenCalledTimes(3);
    expect(complete).not.toHaveBeenCalled();
    expect(input.store.getMatch(input.matchId)).toMatchObject({ result: "forfeit", forfeit_seat: 1, forfeit_cause: "invalid_action" });
    expect(input.store.parsedEvents(input.matchId).filter((event) => event.type === "action")).toHaveLength(0);
  });
});
