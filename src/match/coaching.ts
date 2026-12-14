import type { CheckersView, FleetView, GameModule, Outcome, Seat } from "../rules/types.js";

export type CoachingNote = {
  seq: number | null;
  title: string;
  evidence: string;
  suggestion: string;
};

type Event = { seq: number; type: string; payload: Record<string, unknown> };
type Shot = { seq: number; cell: string; hit: boolean };
type Search = { remaining: number; limited: boolean };

// Replay and search are independently bounded. An incomplete search never proves safety.
const MAX_EVENTS = 4096;
const MAX_ACTIONS = 1024;
const MAX_BRANCHES = 64;
const MAX_SEARCH = 2048;

function won(outcome: Outcome, seat: Seat): boolean {
  return typeof outcome === "object" && outcome.winner === seat;
}

function label(action: unknown): string {
  const value = action as { cell?: string; column?: number; path?: number[] };
  if (value.cell !== undefined) return value.cell;
  if (value.column !== undefined) return `column ${value.column}`;
  return `squares ${value.path!.join(" → ")}`;
}

function branches(game: GameModule<unknown>, state: unknown, search: Search): unknown[] | undefined {
  if (search.remaining <= 0) {
    search.limited = true;
    return;
  }
  const actions = game.legalActions(state, game.turn(state));
  if (actions === null || actions.length > MAX_BRANCHES || actions.length > search.remaining) {
    search.limited = true;
    return;
  }
  search.remaining -= actions.length;
  return actions;
}

function winningReply(game: GameModule<unknown>, state: unknown, search: Search):
  { complete: boolean; action?: unknown } {
  if (game.outcome(state) !== "ongoing") return { complete: true };
  const actions = branches(game, state, search);
  if (!actions) return { complete: false };
  const seat = game.turn(state);
  return { complete: true, action: actions.find(action => won(game.outcome(game.apply(state, action)), seat)) };
}

function lineNote(
  game: GameModule<unknown>, before: unknown, after: unknown, action: unknown,
  seat: Seat, seq: number, search: Search,
): CoachingNote | undefined {
  if (won(game.outcome(after), seat)) return;
  const actions = branches(game, before, search);
  if (!actions) return;
  const alternatives = actions.map(candidate => ({ action: candidate, state: game.apply(before, candidate) }));
  const win = alternatives.find(candidate => won(game.outcome(candidate.state), seat));
  if (win) return {
    seq, title: "Immediate win available",
    evidence: `At seq ${seq}, ${label(action)} did not win; legal ${label(win.action)} would have won immediately.`,
    suggestion: `Playbook: check every legal move for a win before choosing; here, play ${label(win.action)}.`,
  };
  const reply = winningReply(game, after, search);
  if (reply.action === undefined) return;
  for (const candidate of alternatives) {
    const defense = winningReply(game, candidate.state, search);
    if (defense.complete && defense.action === undefined) return {
      seq, title: "Immediate win allowed",
      evidence: `At seq ${seq}, ${label(action)} allowed the opponent to win immediately with ${label(reply.action)}. Legal ${label(candidate.action)} allowed no immediate winning reply.`,
      suggestion: `Playbook: when no immediate win is available, check opponent replies; here, play ${label(candidate.action)} to avoid the one-move loss. This does not establish a longer-term win.`,
    };
  }
}

function pieces(game: GameModule<unknown>, state: unknown, seat: Seat): CheckersView["pieces"] {
  return (game.view(state, seat) as CheckersView).pieces;
}

function checkersNote(
  game: GameModule<unknown>, before: unknown, after: unknown, action: unknown,
  seat: Seat, seq: number, search: Search,
): CoachingNote | undefined {
  const prior = pieces(game, before, seat);
  const next = pieces(game, after, seat);
  const path = (action as { path: number[] }).path;
  const origin = String(path[0]);
  const destination = String(path.at(-1));
  const captured = Object.keys(prior).length - Object.keys(next).length;
  if (prior[origin]?.endsWith("man") && next[destination]?.endsWith("king")) return {
    seq, title: "Promotion recorded",
    evidence: `At seq ${seq}, ${label(action)} crowned your man on square ${destination} and captured ${captured} piece(s).`,
    suggestion: `Playbook: account for crowning when comparing legal paths. This path ends at square ${destination}; a man cannot continue jumping as a newly crowned king in the same turn.`,
  };
  if (game.outcome(after) === "ongoing") {
    const replies = branches(game, after, search) ?? [];
    const reply = replies.find(candidate => pieces(game, game.apply(after, candidate), seat)[destination] === undefined);
    if (reply !== undefined) return {
      seq, title: captured > 0 ? "Capture permits a recapture" : "Piece exposed to a legal capture",
      evidence: `At seq ${seq}, ${label(action)} captured ${captured} piece(s). The opponent could legally reply ${label(reply)}, removing your piece on square ${destination}.`,
      suggestion: `Playbook: before choosing ${label(action)}, inspect the reply ${label(reply)} and count material after the exchange. This one-reply observation does not establish the best move.`,
    };
  }
  const alternatives = branches(game, before, search) ?? [];
  for (const candidate of alternatives) {
    const count = Object.keys(prior).length - Object.keys(pieces(game, game.apply(before, candidate), seat)).length;
    if (count > captured) return {
      seq, title: "Larger capture available",
      evidence: `At seq ${seq}, ${label(action)} captured ${captured} piece(s); legal ${label(candidate)} captured ${count}.`,
      suggestion: `Playbook: compare the full legal capture paths, including ${label(candidate)}, then check recaptures. The larger immediate capture alone does not prove a better overall move.`,
    };
  }
  if (captured > 0) return {
    seq, title: "Material captured",
    evidence: `At seq ${seq}, ${label(action)} removed ${captured} opposing piece(s).`,
    suggestion: `Playbook: enumerate complete legal jumps; ${label(action)} captured ${captured} piece(s). Compare the resulting position before selecting a path.`,
  };
}

function neighbors(cell: string): string[] {
  const col = cell.charCodeAt(0) - 65;
  const row = Number(cell.slice(1));
  return [[col - 1, row], [col + 1, row], [col, row - 1], [col, row + 1]]
    .filter(([c, r]) => c >= 0 && c < 10 && r >= 1 && r <= 10)
    .map(([c, r]) => `${String.fromCharCode(65 + c)}${r}`);
}

// Deliberately accepts only own revealed shots: no placements, ships or opponent shots.
function fleetFollowup(prior: Shot[], shot: Shot): CoachingNote | undefined {
  const hit = prior.at(-1);
  if (!hit?.hit) return;
  const adjacent = neighbors(hit.cell);
  const candidate = adjacent.find(cell => !prior.some(previous => previous.cell === cell));
  if (!candidate || adjacent.includes(shot.cell)) return;
  return {
    seq: shot.seq, title: "Hit follow-up option",
    evidence: `Your shot at ${hit.cell} hit at seq ${hit.seq}; your next shot was ${shot.cell} at seq ${shot.seq}. ${candidate} was an untried adjacent cell.`,
    suggestion: `Playbook: if a hit still needs follow-up, consider an untried orthogonal neighbor such as ${candidate}. Shot history alone does not prove that your chosen shot was an error.`,
  };
}

function summary(result: Event | undefined, outcome: Outcome, seat: Seat, lastSeq: number | null): CoachingNote {
  const seq = result?.seq ?? lastSeq;
  const citation = seq === null ? "" : ` At seq ${seq}.`;
  if (result?.payload.result === "forfeit") {
    const own = result.payload.forfeitSeat === seat;
    const cause = result.payload.forfeitCause;
    const provider = cause === "model_error";
    if (cause === "budget_exhausted") {
      return {
        seq, title: "Match ended by forfeit",
        evidence: `${own ? "Your agent" : "The opponent"} forfeited because the AI budget or request limit was reached.${citation}`,
        suggestion: "Demo matches remain available without AI allowance. This result does not establish a coaching or tactical failure.",
      };
    }
    return {
      seq, title: "Match ended by forfeit",
      evidence: `${own ? "Your agent" : "The opponent"} forfeited${provider ? " after repeated provider errors" : cause === "invalid_action" ? " after repeated invalid replies/actions" : " (no recognized cause recorded)"}.${citation}`,
      suggestion: provider
        ? "Check provider availability and configuration before retrying. This result does not establish a coaching or tactical failure."
        : cause === "invalid_action"
          ? own
            ? "Playbook: return one action in the required format and validate it against the current legal actions."
            : "The opponent's invalid replies establish no issue with your agent's strategy. Review the opponent's recorded failure; do not automatically change your playbook because of this forfeit."
          : "Review the recorded failure cause before changing the playbook.",
    };
  }
  const recorded = result?.payload;
  const winner = recorded?.result === "decided" ? recorded.winnerSeat
    : typeof outcome === "object" ? outcome.winner : undefined;
  const draw = recorded?.result === "draw" || outcome === "draw";
  return {
    seq, title: "Match review",
    evidence: `${draw ? "The match was drawn." : winner === seat ? "Your agent won." : winner === 0 || winner === 1 ? "Your agent lost." : "No completed result is available in the reviewed events."}${citation}`,
    suggestion: "Use the cited positions to refine the playbook; a match result alone does not identify a tactical issue.",
  };
}

/** Caller enforces finished-match status and participant access. Pass raw stored events.
 * Reads at most 4,096 events, replays 1,024 actions and budgets 2,048 search edges,
 * with at most 64 legal branches per position. No external inference is performed.
 */
export function coachingNotes(
  game: GameModule<unknown>, firstSeat: Seat, events: Event[], seat: Seat,
): CoachingNote[] {
  const ordered = events.slice(0, MAX_EVENTS).sort((a, b) => a.seq - b.seq);
  const notes: CoachingNote[] = [];
  const shots: Shot[] = [];
  const search: Search = { remaining: MAX_SEARCH, limited: false };
  let state = game.start(firstSeat);
  let result: Event | undefined;
  let lastSeq: number | null = null;
  let count = 0;
  let incomplete = events.length > MAX_EVENTS;
  let stopped = false;
  for (const event of ordered) {
    if (event.type === "result") {
      result = event;
      break;
    }
    if (event.type !== "action" || stopped) continue;
    if (count >= MAX_ACTIONS || game.outcome(state) !== "ongoing"
      || event.payload.seat !== game.turn(state)
      || game.validate(state, game.turn(state), event.payload.action) !== "ok") {
      stopped = true;
      incomplete = true;
      continue;
    }
    const before = state;
    const actor = game.turn(state);
    state = game.apply(state, event.payload.action);
    count += 1;
    lastSeq = event.seq;
    if (actor !== seat) continue;
    if (game.id === "fleet") {
      // Even for finished games, never inspect ships or use a spectator view.
      const revealed = (game.view(state, seat) as FleetView).shots.at(-1);
      if (!revealed || revealed.seat !== seat) continue;
      const shot = { seq: event.seq, cell: revealed.cell, hit: revealed.hit };
      if (notes.length < 2 && !notes.some(note => note.title === "Hit follow-up option")) {
        const note = fleetFollowup(shots, shot);
        if (note) notes.push(note);
      }
      shots.push(shot);
    } else if (notes.length < 3 && search.remaining > 0) {
      const note = game.id === "checkers"
        ? checkersNote(game, before, state, event.payload.action, seat, event.seq, search)
        : lineNote(game, before, state, event.payload.action, seat, event.seq, search);
      if (note) notes.push(note);
    }
  }
  if (shots.length > 0) {
    const last = shots.at(-1)!;
    const hits = shots.filter(shot => shot.hit).length;
    notes.push({
      seq: last.seq, title: "Revealed shot efficiency",
      evidence: `Through seq ${last.seq}, your ${shots.length} revealed shots produced ${hits} hits and ${shots.length - hits} misses.`,
      suggestion: `Playbook: retain the result of each shot, including ${last.cell}, and select only untried cells. Use observed hits to consider follow-ups; hit rate alone does not establish a strategy error.`,
    });
  }
  const overview = summary(result, game.outcome(state), seat, lastSeq);
  if (notes.length === 0) overview.evidence += count === 0
    ? " No legal actions were replayed; no specific tactical issue can be identified."
    : " No specific tactical issue was identified by this bounded analysis.";
  if (incomplete) overview.evidence += " Only a valid, bounded prefix was replayed; the action review is incomplete.";
  if (search.limited || search.remaining <= 0) overview.evidence += " The tactical search limit was reached; unchecked alternatives remain.";
  return [overview, ...notes].slice(0, 4);
}
