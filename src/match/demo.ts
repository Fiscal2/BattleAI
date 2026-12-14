import type { ChatMessage, Completion } from "../model/client.js";
import { choosePracticeAction } from "./practice.js";

/** Local deterministic play; coaching snapshots are recorded but do not guide decisions. */
export async function demoCompleter(messages: ChatMessage[]): Promise<Completion> {
  const invalid: Completion = { error: "Invalid demo turn context.", category: "invalid_reply" };
  // Only the initial runner-generated user message is authoritative. Coaching is
  // JSON on a later line; assistant replies and retry messages are not context.
  if (messages[0]?.role !== "system" || messages[1]?.role !== "user") return invalid;
  const [gameLine, seatLine, observationLine, actionsLine] = messages[1].content.split("\n");
  const gameId = gameLine?.slice("game: ".length);
  if (!gameLine?.startsWith("game: ") ||
      (gameId !== "tictactoe" && gameId !== "four" && gameId !== "checkers" && gameId !== "fleet") ||
      (seatLine !== "seat: 0" && seatLine !== "seat: 1") ||
      !observationLine?.startsWith("observation: ")) return invalid;
  try {
    const observation = JSON.parse(observationLine.slice("observation: ".length));
    if (!observation || observation.game !== gameId || observation.outcome !== "ongoing" ||
        observation.turn !== Number(seatLine.slice("seat: ".length))) return invalid;
    let legal: unknown[] | null;
    if (actionsLine?.startsWith("legal: ")) {
      const parsed: unknown = JSON.parse(actionsLine.slice("legal: ".length));
      if (!Array.isArray(parsed) || parsed.length === 0) return invalid;
      legal = parsed;
    } else if (gameId === "fleet" && observation.phase === "place" && actionsLine?.startsWith("placement: ")) {
      legal = null;
    } else {
      return invalid;
    }
    const action = choosePracticeAction(gameId, observation, legal);
    if (action === null || typeof action !== "object" || Array.isArray(action)) return invalid;
    return { content: JSON.stringify(action) };
  } catch {
    return invalid;
  }
}
