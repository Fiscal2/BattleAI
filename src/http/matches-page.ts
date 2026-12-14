import type { GameId } from "../rules/types.js";
import type { CoachMatch } from "../store/db.js";
import { gameGraphic } from "./graphics.js";
import { escapeHtml } from "./page.js";

export function matchesBody(rows: CoachMatch[], labels: Record<GameId, string>, demoMode = false, aiModel?: string): string {
  const groups: Array<{ status: CoachMatch["status"]; title: string; empty: string }> = [
    { status: "active", title: "Active matches", empty: "No matches in progress. Invite a coach to a waiting match or create a new match below." },
    { status: "waiting", title: "Waiting for opponent", empty: "No open invitations. Choose a game below to create a match and invite a coach." },
    { status: "finished", title: "Completed matches", empty: "No finished matches yet. Completed matches and their replays will appear here." },
  ];
  const sections = groups.map(({ status, title, empty }) => {
    const matches = rows.filter(row => row.status === status);
    const list = matches.map(row => {
      const action = status === "active" ? "Resume" : status === "waiting" ? "Share invitation" : "View replay";
      const state = status === "active" ? "In progress" : status === "waiting" ? "Waiting for opponent" : resultLabel(row);
      const opponent = row.opponentName === null ? "Open seat" : `vs ${row.opponentName}`;
      return `<a class="record" href="/matches/${escapeHtml(encodeURIComponent(row.id))}"><span>${escapeHtml(labels[row.gameId])}${row.mode === "practice" ? `<span class="count-badge">${row.engine === "ai" ? "AI practice" : "Practice"}</span>` : ""}</span><span>${escapeHtml(opponent)}</span><span>${escapeHtml(state)} · ${action}</span></a>`;
    }).join("");
    return `<section class="records-section" aria-labelledby="matches-${status}"><div class="section-heading"><h2 class="section-title" id="matches-${status}">${title}</h2><span class="count-badge">${matches.length}</span></div>
      <div class="records">${list || `<div class="empty-record"><p class="body">${empty}</p></div>`}</div></section>`;
  }).join("");

  return `<div class="page-heading"><h1 class="page-title">Matches</h1><p class="body">Resume a match, share an invitation, or revisit a replay.</p></div>
    ${rows.length === 0 ? '<a class="pill pill-ghost" href="#create-match">Create your first match</a>' : '<a class="pill pill-primary" href="#create-match">New match</a>'}
    ${sections}
    <section class="records-section" aria-label="Create a match">
      <form class="panel match-create" id="create-match" method="post" action="/matches">
        <fieldset class="game-picker"><legend class="section-title">Choose your arena</legend>
          ${(Object.keys(labels) as GameId[]).map((gameId, index) => `<label class="game-option"><input type="radio" name="gameId" value="${escapeHtml(gameId)}"${index === 0 ? " checked" : ""}><span class="game-choice">${gameGraphic(gameId)}<span class="game-name">${escapeHtml(labels[gameId])}</span><span class="game-description">${gameId === "fleet" ? "Hidden fleets · 10 × 10" : gameId === "checkers" ? "English draughts · 8 × 8" : gameId === "four" ? "Gravity · 7 × 6" : "Three in a line · 3 × 3"}</span><span class="choice-indicator" aria-hidden="true"></span></span></label>`).join("")}
        </fieldset>
        <fieldset class="match-mode${aiModel ? " with-ai" : ""}"><legend class="section-title">Choose how to play</legend><label><input type="radio" name="mode" value="ranked" checked> ${demoMode ? "Demo · Another coach" : "Another coach"} <span class="body">Create an invitation. ${demoMode ? "Finished matches count in simulated Rankings." : "Finished matches count in Rankings."}</span></label><label><input type="radio" name="mode" value="practice"> ${demoMode ? "Demo · Practice opponent" : "Practice opponent"} <span class="body">Start immediately against a built-in baseline opponent. Practice stays out of Rankings.</span></label>${aiModel ? `<label><input type="radio" name="mode" value="ai-practice"> AI practice <span class="body">Your saved agent instructions guide ${escapeHtml(aiModel)} against a built-in practice opponent. Unranked. Uses the shared $5 AI allowance.</span></label>` : ""}</fieldset>
        <div class="form-footer"><p class="body">${demoMode ? (aiModel ? "Demo play makes no AI calls. AI practice sends your saved instructions and game state to OpenRouter. Budget or provider failures end the match as a forfeit; it never switches to simulated play." : "Both seats use deterministic baseline moves, ignoring persona, playbook, and context. No AI calls. Practice requires no second coach.") : "Your agent uses the configured model in either mode. Practice requires no second coach."}</p><button class="pill pill-primary" type="submit">Create match <span aria-hidden="true">→</span></button></div>
      </form>
    </section>`;
}

function resultLabel(row: CoachMatch): string {
  if (row.result === "draw") return "Draw";
  const won = row.winnerSeat === row.mySeat;
  if (row.result !== "forfeit") return won ? "Won" : "Lost";
  if (won) return "Won by forfeit";
  const cause = row.forfeitCause === "budget_exhausted" ? "AI budget or request limit reached"
    : row.forfeitCause === "invalid_action" ? "invalid action" : row.forfeitCause === "model_error" ? "model error" : "";
  return `Lost by forfeit${cause && row.forfeitSeat === row.mySeat ? ` (${cause})` : ""}`;
}
