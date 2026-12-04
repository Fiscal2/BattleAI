import type { FleetView, FourView, GameId, TicTacToeView } from "../rules/types.js";

type Grid = Array<Array<string | null>>;

function completesLine(grid: Grid, row: number, column: number, mark: string, length: number): boolean {
  return [[1, 0], [0, 1], [1, 1], [1, -1]].some(([dr, dc]) => {
    let count = 1;
    for (const direction of [-1, 1]) {
      for (let step = 1; step < length; step++) {
        if (grid[row + direction * step * dr]?.[column + direction * step * dc] !== mark) break;
        count += 1;
      }
    }
    return count >= length;
  });
}

function bestAction(legal: unknown[], score: (action: unknown) => number): unknown {
  let best = legal[0];
  let bestScore = -Infinity;
  for (const action of legal) {
    const value = score(action);
    if (value > bestScore) {
      best = action;
      bestScore = value;
    }
  }
  return best;
}

function fleetPoint(cell: string): [number, number] {
  return [cell.charCodeAt(0) - 65, Number(cell.slice(1)) - 1];
}

/** A deterministic baseline using only the acting seat's observation and legal actions. */
export function choosePracticeAction(gameId: GameId, observation: unknown, legal: unknown[] | null): unknown {
  if (legal === null) {
    if (gameId !== "fleet") return null;
    // Fixed, non-overlapping horizontal ships. No opponent placement is consulted.
    return {
      ships: [5, 4, 3, 3, 2].map((length, index) => ({
        length,
        cells: Array.from({ length }, (_, column) => `${"ABCDEFGHIJ"[column]}${index * 2 + 1}`),
      })),
    };
  }
  if (legal.length === 0) return null;

  switch (gameId) {
    case "tictactoe": {
      const { cells } = observation as TicTacToeView;
      const grid = [cells.slice(0, 3), cells.slice(3, 6), cells.slice(6, 9)];
      // The first mark is X regardless of which seat started the match.
      const own = cells.filter((cell) => cell !== null).length % 2 === 0 ? "X" : "O";
      return bestAction(legal, (action) => {
        const { cell } = action as { cell: string };
        const row = Number(cell[1]) - 1;
        const column = Number(cell[3]) - 1;
        if (completesLine(grid, row, column, own, 3)) return 100;
        if (completesLine(grid, row, column, own === "X" ? "O" : "X", 3)) return 50;
        return row === 1 && column === 1 ? 2 : row !== 1 && column !== 1 ? 1 : 0;
      });
    }
    case "four": {
      const { grid } = observation as FourView;
      const own = grid.flat().filter((cell) => cell !== null).length % 2 === 0 ? "A" : "B";
      return bestAction(legal, (action) => {
        const column = (action as { column: number }).column - 1;
        const row = grid.findIndex((cells) => cells[column] === null);
        if (completesLine(grid, row, column, own, 4)) return 100;
        if (completesLine(grid, row, column, own === "A" ? "B" : "A", 4)) return 50;
        return 3 - Math.abs(column - 3);
      });
    }
    case "checkers":
      // The rules already restrict the list to complete capture paths when captures exist.
      return bestAction(legal, (action) => (action as { path: number[] }).path.length);
    case "fleet": {
      const view = observation as FleetView;
      // Deliberately never inspect ships, even if handed a spectator view by mistake.
      const hits = view.shots.filter((shot) => shot.seat === view.turn && shot.hit)
        .map((shot) => fleetPoint(shot.cell));
      return bestAction(legal, (action) => {
        const [column, row] = fleetPoint((action as { cell: string }).cell);
        const adjacentHits = hits.filter(([x, y]) => Math.abs(x - column) + Math.abs(y - row) === 1).length;
        // Target untried neighbors of revealed hits, then hunt on alternating squares.
        return adjacentHits * 10 + ((column + row) % 2 === 0 ? 1 : 0);
      });
    }
  }
}
