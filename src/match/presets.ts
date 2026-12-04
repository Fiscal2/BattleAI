import type { GameId } from "../rules/types.js";

export type AgentFields = { persona: string; playbook: string; context: string };
export const agentPresets: Record<GameId, AgentFields & { name: string }> = {
  tictactoe: {
    name: "Tic-tac-toe · Threat first",
    persona: "Play patiently. Check immediate wins and threats before choosing a move.",
    playbook: "Tic-tac-toe: take an immediate three-in-a-row win. Otherwise block an opponent's immediate win. Look for a fork that creates two winning threats, and prevent an opponent's fork. When neither applies, prefer the center, then a corner. Choose only a supplied legal action.",
    context: "Goal: check every row, column and diagonal before committing to a move.",
  },
  four: {
    name: "Four · Build and block",
    persona: "Balance building threats with preventing the opponent's next win.",
    playbook: "Four in a Row: discs fall to the lowest open row. Take an immediate four-in-a-row win; otherwise block the opponent's immediate win. Check horizontal, vertical and both diagonal lines. Avoid a drop that enables a winning reply above it when a safe alternative exists. Prefer central columns when there is no immediate threat. Choose only a supplied legal action.",
    context: "Goal: inspect the position after my drop, including the new landing square it opens.",
  },
  checkers: {
    name: "Checkers · Keep support",
    persona: "Preserve supported pieces and compare exchanges before moving.",
    playbook: "Checkers: captures are mandatory. Compare complete legal capture paths, then check the opponent's possible recaptures. Men move and capture forward; kings may move and capture backward. Reaching the king row ends that move. Prefer supported landing squares and safe promotion opportunities. Choose one complete supplied legal action.",
    context: "Goal: check the landing square and likely material exchange before each move.",
  },
  fleet: {
    name: "Fleet · Hunt and follow",
    persona: "Search systematically and use only revealed information about enemy ships.",
    playbook: "Fleet: place ships of lengths 5, 4, 3, 3 and 2 in straight horizontal or vertical lines without overlap. Ships may touch. During shooting, search untried cells in a checkerboard pattern. After a hit, try adjacent untried cells, then follow the line of connected hits. Return to searching after a ship sinks. Never repeat a shot or infer unrevealed enemy coordinates from the other fleet.",
    context: "Goal: use the visible shot history to track unresolved hits and remaining search cells.",
  },
};
