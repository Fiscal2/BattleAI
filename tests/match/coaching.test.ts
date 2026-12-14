import { describe, expect, it, vi } from "vitest";
import { coachingNotes } from "../../src/match/coaching.ts";
import { games } from "../../src/rules/index.ts";
import { checkers, setup } from "../../src/rules/checkers.ts";
import type { GameModule, Seat } from "../../src/rules/types.ts";

type Event = Parameters<typeof coachingNotes>[2][number];

function history(game: GameModule<unknown>, actions: unknown[], firstSeat: Seat = 0): Event[] {
  let state = game.start(firstSeat);
  return actions.map((action, index) => {
    const seat = game.turn(state);
    expect(game.validate(state, seat, action)).toBe("ok");
    state = game.apply(state, action);
    return { seq: 10 + index * 2, type: "action", payload: { seat, action } };
  });
}

function result(cause?: string, forfeitSeat: Seat = 0): Event {
  return { seq: 1000, type: "result", payload: cause
    ? { result: "forfeit", forfeitCause: cause, forfeitSeat, winnerSeat: 1 - forfeitSeat }
    : { result: "draw", winnerSeat: null } };
}

function tic(cells: string[], firstSeat: Seat = 0) {
  return history(games.tictactoe, cells.map(cell => ({ cell })), firstSeat);
}

function four(columns: number[], firstSeat: Seat = 0) {
  return history(games.four, columns.map(column => ({ column })), firstSeat);
}

function at(notes: ReturnType<typeof coachingNotes>, seq: number) {
  return notes.filter(note => note.seq === seq && note.title !== "Match review");
}

function checkersPosition(input: Parameters<typeof setup>[0]): GameModule<unknown> {
  return { ...checkers, start: () => setup(input) } as GameModule<unknown>;
}

function placement(offset = 0) {
  return { ships: [5, 4, 3, 3, 2].map((length, index) => ({
    length, cells: Array.from({ length }, (_, col) => `${String.fromCharCode(65 + col + offset)}${index + 1}`),
  })) };
}

describe("coachingNotes", () => {
  it.each([0, 1] as const)("finds a missed Tic win with first seat %s, but accepts taking it", firstSeat => {
    const prefix = ["r1c1", "r2c1", "r1c2", "r2c2"];
    const bad = coachingNotes(games.tictactoe, firstSeat, tic([...prefix, "r3c3"], firstSeat), firstSeat);
    expect(at(bad, 18)).toEqual([expect.objectContaining({
      title: "Immediate win available", evidence: expect.stringContaining("r1c3"),
      suggestion: expect.stringContaining("play r1c3"),
    })]);
    const good = coachingNotes(games.tictactoe, firstSeat, tic([...prefix, "r1c3"], firstSeat), firstSeat);
    expect(at(good, 18)).toEqual([]);
    expect(good[0].evidence).toContain("Your agent won");
  });

  it("finds an avoidable Tic loss and does not flag the adjacent blocking move", () => {
    const prefix = ["r1c1", "r2c1", "r3c3", "r2c2"];
    const bad = coachingNotes(games.tictactoe, 0, tic([...prefix, "r1c2"]), 0);
    expect(at(bad, 18)).toEqual([expect.objectContaining({ title: "Immediate win allowed" })]);
    expect(at(bad, 18)[0].evidence).toContain("r2c3");
    expect(at(coachingNotes(games.tictactoe, 0, tic([...prefix, "r2c3"]), 0), 18)).toEqual([]);
  });

  it.each([0, 1] as const)("finds Four wins and safe defenses with first seat %s", firstSeat => {
    const winPrefix = [1, 7, 2, 7, 3, 6];
    const miss = coachingNotes(games.four, firstSeat, four([...winPrefix, 5], firstSeat), firstSeat);
    expect(at(miss, 22)).toEqual([expect.objectContaining({
      title: "Immediate win available", suggestion: expect.stringContaining("column 4"),
    })]);
    expect(at(coachingNotes(games.four, firstSeat, four([...winPrefix, 4], firstSeat), firstSeat), 22)).toEqual([]);
    const defensePrefix = [7, 1, 7, 2, 6, 3];
    const loss = coachingNotes(games.four, firstSeat, four([...defensePrefix, 6], firstSeat), firstSeat);
    expect(at(loss, 22)).toEqual([expect.objectContaining({
      title: "Immediate win allowed", suggestion: expect.stringContaining("column 4"),
    })]);
    expect(at(coachingNotes(games.four, firstSeat, four([...defensePrefix, 4], firstSeat), firstSeat), 22)).toEqual([]);
  });

  it("does not call an unavoidable immediate loss avoidable", () => {
    // Opponent can complete either end of columns 2,3,4; no legal move blocks both.
    const events = four([7, 2, 7, 3, 6, 4, 1]);
    expect(at(coachingNotes(games.four, 0, events, 0), 22)).toEqual([]);
  });

  it("uses legal multi-jump paths, with an adjacent full-capture control", () => {
    const game = checkersPosition({ turn: "red", pieces: {
      2: "red-man", 9: "red-man", 12: "red-man", 14: "white-man",
      16: "white-man", 22: "white-man", 32: "white-king",
    } });
    const bad = coachingNotes(game, 0, history(game, [{ path: [12, 19] }]), 0);
    expect(bad).toContainEqual(expect.objectContaining({
      seq: 10, title: "Larger capture available", evidence: expect.stringContaining("9 → 18 → 25"),
      suggestion: expect.stringContaining("does not prove a better overall move"),
    }));
    const good = coachingNotes(game, 0, history(game, [{ path: [9, 18, 25] }]), 0);
    expect(good.some(note => note.title === "Larger capture available")).toBe(false);
    expect(good).toContainEqual(expect.objectContaining({ title: "Material captured", evidence: expect.stringContaining("2 opposing") }));
  });

  it("identifies a verifiable legal recapture and gives its complete path", () => {
    const game = checkersPosition({ turn: "red", pieces: {
      9: "red-man", 14: "white-man", 23: "white-man", 27: "red-man", 32: "white-king",
    } });
    const events = history(game, [{ path: [9, 18] }]);
    const after = game.apply(game.start(0), { path: [9, 18] });
    expect(game.validate(after, 1, { path: [23, 14] })).toBe("ok");
    const notes = coachingNotes(game, 0, events, 0);
    expect(notes).toContainEqual(expect.objectContaining({
      title: "Capture permits a recapture", evidence: expect.stringContaining("23 → 14"),
      suggestion: expect.stringContaining("count material after the exchange"),
    }));
  });

  it.each([0, 1] as const)("records actual crowning and respects its turn-ending rule for seat %s", seat => {
    const game = checkersPosition({ firstSeat: seat, turn: "red", pieces: {
      22: "red-man", 26: "white-man", 27: "white-man",
    } });
    const notes = coachingNotes(game, seat, history(game, [{ path: [22, 31] }], seat), seat);
    expect(notes).toContainEqual(expect.objectContaining({
      seq: 10, title: "Promotion recorded", evidence: expect.stringContaining("square 31"),
      suggestion: expect.stringContaining("cannot continue jumping"),
    }));
    expect(JSON.stringify(notes)).not.toContain("31 → 24");
  });

  it("replays the real Checkers opening and gives an honest quiet-move fallback", () => {
    const events = history(games.checkers, [{ path: [9, 13] }, { path: [21, 17] }]);
    const notes = coachingNotes(games.checkers, 0, [...events, result()], 0);
    expect(notes).toHaveLength(1);
    expect(notes[0].evidence).toContain("No specific tactical issue");
  });

  it.each([0, 1] as const)("attributes zero-action provider forfeits correctly for participant %s", seat => {
    const notes = coachingNotes(games.tictactoe, 1, [result("model_error", 0)], seat);
    expect(notes).toHaveLength(1);
    expect(notes[0].seq).toBe(1000);
    expect(notes[0].evidence).toContain(seat === 0 ? "Your agent forfeited" : "The opponent forfeited");
    expect(notes[0].evidence).toContain("provider errors");
    expect(notes[0].suggestion).toContain("does not establish a coaching or tactical failure");
    expect(notes[0].evidence).toContain("No legal actions");
  });

  it("does not confuse invalid replies with provider availability or echo private cause details", () => {
    const own = coachingNotes(games.four, 0, [result("invalid_action")], 0)[0];
    expect(own.evidence).toContain("invalid replies/actions");
    expect(own.suggestion).toContain("return one action in the required format");
    const opponent = coachingNotes(games.four, 0, [result("invalid_action")], 1)[0];
    expect(opponent.evidence).toContain("The opponent forfeited");
    expect(opponent.suggestion).toContain("no issue with your agent's strategy");
    expect(opponent.suggestion).toContain("do not automatically change your playbook");
    expect(opponent.suggestion).not.toContain("return one action");
    const privateCause = "private-provider-detail-do-not-echo";
    expect(JSON.stringify(coachingNotes(games.four, 0, [result(privateCause)], 0))).not.toContain(privateCause);
  });

  it.each([0, 1] as const)("explains budget forfeits without blaming the model or coaching for participant %s", seat => {
    const [note] = coachingNotes(games.tictactoe, 0, [result("budget_exhausted", 0)], seat);
    expect(note.evidence).toContain(seat === 0 ? "Your agent forfeited" : "The opponent forfeited");
    expect(note.evidence).toContain("AI budget or request limit was reached");
    expect(note.suggestion).toContain("Demo matches remain available");
    expect(note.suggestion).toContain("does not establish a coaching or tactical failure");
    expect(JSON.stringify(note)).not.toMatch(/provider errors|provider availability|Check provider/);
  });

  it.each([0, 1] as const)("bases Fleet follow-up suggestions on own shots for first seat %s", firstSeat => {
    const own = firstSeat;
    const events = history(games.fleet, [placement(), placement(),
      { cell: "A1" }, { cell: "J10" }, { cell: "J9" },
    ], firstSeat);
    const notes = coachingNotes(games.fleet, firstSeat, [...events, result()], own);
    expect(notes).toContainEqual(expect.objectContaining({
      seq: 18, title: "Hit follow-up option", evidence: expect.stringContaining("B1 was an untried adjacent cell"),
      suggestion: expect.stringContaining("does not prove that your chosen shot was an error"),
    }));
    expect(notes).toContainEqual(expect.objectContaining({
      title: "Revealed shot efficiency", evidence: expect.stringContaining("2 revealed shots produced 1 hits and 1 misses"),
    }));
    expect(JSON.stringify(notes)).not.toContain("J10");
    const adjacent = history(games.fleet, [placement(), placement(),
      { cell: "A1" }, { cell: "J10" }, { cell: "B1" },
    ], firstSeat);
    expect(coachingNotes(games.fleet, firstSeat, adjacent, own).some(note => note.title === "Hit follow-up option")).toBe(false);
  });

  it("never uses opponent placements, even after a result or a sink, and ignores opponent shots", () => {
    // Both opponents reveal identical own shot results; everything else can differ.
    const run = (offset: number, opponentShot: string) => {
      const hidden = placement(offset);
      hidden.ships[4] = { length: 2, cells: ["A10", "B10"] };
      const events = history(games.fleet, [placement(), hidden,
        { cell: "A10" }, { cell: opponentShot }, { cell: "B10" }, { cell: "J9" }, { cell: "J10" },
      ]);
      return coachingNotes(games.fleet, 0, [...events, result("model_error", 1)], 0);
    };
    const notes = run(0, "A6");
    expect(notes).toEqual(run(5, "I8"));
    const text = JSON.stringify(notes);
    for (const hidden of ["F1", "G2", "H3", "I8", "A6", "J9"]) expect(text).not.toContain(hidden);
    expect(text).not.toMatch(/ships|placement|sunk/i);
  });

  it.each(Object.keys(games) as Array<keyof typeof games>)("handles empty/zero-action %s deterministically", id => {
    expect(coachingNotes(games[id], 1, [], 0)).toEqual([expect.objectContaining({
      seq: null, evidence: expect.stringContaining("No legal actions"),
    })]);
    expect(coachingNotes(games[id], 1, [result()], 0)).toEqual([expect.objectContaining({
      seq: 1000, evidence: expect.stringContaining("drawn"),
    })]);
  });

  it("is deterministic, bounded to four notes, preserves inputs and uses actual sequence citations", () => {
    const events = four([1, 7, 2, 7, 3, 6, 5, 6, 5, 7, 2, 1, 4]);
    const snapshot = structuredClone(events);
    const notes = coachingNotes(games.four, 0, events, 0);
    expect(notes.length).toBeLessThanOrEqual(4);
    expect(notes.length).toBeGreaterThan(1);
    expect(coachingNotes(games.four, 0, events, 0)).toEqual(notes);
    expect(coachingNotes(games.four, 0, [...events].reverse(), 0)).toEqual(notes);
    expect(events).toEqual(snapshot);
    for (const note of notes) {
      expect(events.some(event => event.seq === note.seq)).toBe(true);
      expect(note.evidence).toContain(`seq ${note.seq}`);
    }
  });

  it("stops replay at an invalid action rather than inventing later positions", () => {
    const events = tic(["r1c1"]);
    events.push({ seq: 12, type: "action", payload: { seat: 1, action: { cell: "r1c1" } } });
    events.push({ seq: 14, type: "action", payload: { seat: 0, action: { cell: "r1c2" } } }, result());
    const notes = coachingNotes(games.tictactoe, 0, events, 0);
    expect(notes).toHaveLength(1);
    expect(notes[0].evidence).toContain("review is incomplete");
    expect(notes[0].seq).toBe(1000);
  });

  it("caps event replay without claiming the unreviewed result", () => {
    const events: Event[] = Array.from({ length: 5000 }, (_, seq) => ({ seq, type: "seated", payload: {} }));
    events.push({ ...result(), seq: 5000 });
    const notes = coachingNotes(games.tictactoe, 0, events, 0);
    expect(notes[0].evidence).toContain("No completed result");
    expect(notes[0].evidence).toContain("review is incomplete");
  });

  it("caps search fan-out and does not infer safety from a truncated branch list", () => {
    const legalActions = vi.fn(() => Array.from({ length: 65 }, () => ({ column: 1 })));
    const game = { ...games.four, legalActions };
    const events = four([7, 1, 7, 2, 6, 3, 6]);
    const notes = coachingNotes(game, 0, events, 0);
    expect(notes).toHaveLength(1);
    expect(notes[0].evidence).toContain("search limit");
    expect(legalActions).toHaveBeenCalledTimes(4);
  });

  it("bounds replay and cumulative search even in an arbitrarily long game", () => {
    const apply = vi.fn((state: unknown) => 1 - (state as number));
    const game: GameModule<unknown> = {
      id: "four", start: seat => seat, turn: state => state as Seat,
      validate: () => "ok", apply, outcome: () => "ongoing", view: () => ({}),
      legalActions: () => Array.from({ length: 7 }, (_, index) => ({ column: index + 1 })),
    };
    const events: Event[] = Array.from({ length: 2000 }, (_, index) => ({
      seq: index, type: "action", payload: { seat: index % 2, action: { column: 1 } },
    }));
    const notes = coachingNotes(game, 0, events, 0);
    expect(apply.mock.calls.length).toBeLessThanOrEqual(1024 + 2048);
    expect(notes[0].seq).toBe(1023);
    expect(notes[0].evidence).toContain("review is incomplete");
    expect(notes[0].evidence).toContain("search limit");
  });

  it.each([0, 1] as const)("replays a complete Fleet win without reading ships for seat %s", firstSeat => {
    const actions: unknown[] = [placement(), placement(5)];
    const targets = (firstSeat === 0 ? placement(5) : placement()).ships.flatMap(ship => ship.cells);
    targets.forEach((cell, index) => {
      actions.push({ cell });
      if (index < targets.length - 1) actions.push({ cell: `${String.fromCharCode(65 + index % 10)}${9 + Math.floor(index / 10)}` });
    });
    const events = history(games.fleet, actions, firstSeat);
    const view = vi.fn((state: unknown, viewer: Seat | "spectator") => {
      expect(viewer).toBe(firstSeat);
      return Object.defineProperty(games.fleet.view(state, viewer), "ships", {
        get() { throw new Error("Coaching must not read ship placements"); },
      });
    });
    const notes = coachingNotes({ ...games.fleet, view }, firstSeat, events, firstSeat);
    expect(notes[0].evidence).toContain("Your agent won");
    expect(notes).toContainEqual(expect.objectContaining({
      title: "Revealed shot efficiency", evidence: expect.stringContaining("17 revealed shots produced 17 hits"),
    }));
    expect(notes.length).toBeLessThanOrEqual(4);
    expect(view).toHaveBeenCalled();
  });
});
