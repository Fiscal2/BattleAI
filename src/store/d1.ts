import type {
  AgentRow, AgentVersion, AgentVersionResults, Coach, CoachMatch, EventRow,
  MatchRow, RankingRow, Snapshot,
} from "./db.js";
import { AI_BUDGET_MICROS, AI_MATCH_REQUEST_LIMIT, AI_REQUEST_LIMIT, PRACTICE_COACH_ID, PRACTICE_NAME, type ApplicationStore } from "./contract.js";

/** Structural subset shared by D1Database and D1DatabaseSession; no Node runtime imports. */
export interface D1Result<T = unknown> {
  results: T[];
  success: boolean;
  meta: { changes: number };
}
export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}
export interface D1Binding {
  prepare(sql: string): D1Statement;
  batch<T = unknown>(statements: D1Statement[]): Promise<D1Result<T>[]>;
}

type Fields = Pick<AgentRow, "persona" | "playbook" | "context">;
type AsyncStore = {
  [K in keyof ApplicationStore]: (...args: Parameters<ApplicationStore[K]>) => Promise<Awaited<ReturnType<ApplicationStore[K]>>>;
};

// Only internal SQL expressions enter these builders. All caller values are bound.
const practiceId = `'${PRACTICE_COACH_ID}'`;
const practiceName = `'${PRACTICE_NAME}'`;
const opponentName = `CASE WHEN other.coach_id = ${practiceId} THEN ${practiceName} ELSE opponent.display_name END`;
const resultLine = `
  (CASE WHEN m.mode = 'practice' THEN CASE WHEN m.engine = 'demo' THEN 'Demo practice: ' ELSE 'AI practice: ' END
    WHEN m.engine = 'demo' THEN 'Demo: ' ELSE '' END) || m.game_id || ', ' ||
  COALESCE(${opponentName}, 'opponent') || ', ' ||
  CASE WHEN m.result = 'draw' THEN 'draw' WHEN m.winner_seat = mine.seat THEN 'win' ELSE 'loss' END ||
  CASE WHEN m.result <> 'draw' AND (m.winner_seat IS NULL OR m.winner_seat <> mine.seat)
    AND m.forfeit_seat = mine.seat AND m.forfeit_cause <> '' THEN ' ' || m.forfeit_cause ELSE '' END`;
function historySql(owner: string, limit = "-1") {
  return `SELECT m.*, ${resultLine} AS line, COALESCE(${opponentName}, '') AS opponent
    FROM matches m JOIN seats mine ON mine.match_id = m.id
    LEFT JOIN seats other ON other.match_id = m.id AND other.seat = (
      SELECT seat FROM seats WHERE match_id = m.id AND coach_id <> mine.coach_id ORDER BY seat LIMIT 1
    )
    LEFT JOIN coaches opponent ON opponent.id = other.coach_id
    WHERE mine.coach_id = ${owner} AND m.status = 'finished' ORDER BY m.ended_at DESC LIMIT ${limit}`;
}
function snapshotSql(owner: string) {
  return `(SELECT json_patch(
    json_object('persona', COALESCE(a.persona, ''), 'playbook', COALESCE(a.playbook, ''),
      'context', COALESCE(a.context, ''), 'results', json((
        SELECT json_group_array(line) FROM (${historySql("who.owner", "10")})
      ))),
    CASE WHEN a.coach_id IS NULL THEN '{}' ELSE json_object('versionId', a.version_id) END
  ) FROM (SELECT ${owner} AS owner) who LEFT JOIN agents a ON a.coach_id = who.owner)`;
}

/** Migrations are applied by deployment tooling, never by a request. */
export function openD1Store(db: D1Binding, beforeActivate?: (matchId: string) => Promise<number>): AsyncStore {
  const now = () => new Date().toISOString();
  const statement = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values);
  async function all<T>(sql: string, ...values: unknown[]): Promise<T[]> {
    return (await statement(sql, ...values).all<T>()).results;
  }
  async function first<T>(sql: string, ...values: unknown[]): Promise<T | undefined> {
    return (await all<T>(sql, ...values))[0];
  }
  const eventInsert = (matchId: string, type: EventRow["type"], payload: unknown, stamp: string, guarded = false) =>
    statement(`INSERT INTO events (match_id, seq, type, payload_json, created_at)
      SELECT ?1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE match_id = ?1), ?2, ?3, ?4
      ${guarded ? "WHERE changes() = 1" : ""} RETURNING *`, matchId, type, JSON.stringify(payload), stamp);
  // Insert the next revision using current SQL state, then update only if that insert happened.
  // Both statements run in one batch, so concurrent saves serialize without duplicate no-op versions.
  const updateAgent = (coachId: string) => statement(`UPDATE agents
    SET (persona, playbook, context, updated_at, version_id) = (
      SELECT persona, playbook, context, created_at, id FROM agent_versions
      WHERE coach_id = ?1 ORDER BY version DESC LIMIT 1
    ) WHERE coach_id = ?1 AND changes() = 1`, coachId);

  async function getAgent(coachId: string): Promise<AgentRow> {
    // Local Store's declared return excludes undefined, although missing agents return it.
    return (await first<AgentRow>("SELECT * FROM agents WHERE coach_id = ?", coachId))!;
  }
  async function getMatch(id: string): Promise<MatchRow | undefined> {
    return first<MatchRow>("SELECT * FROM matches WHERE id = ?", id);
  }
  async function events(matchId: string): Promise<EventRow[]> {
    return all<EventRow>("SELECT * FROM events WHERE match_id = ? ORDER BY seq", matchId);
  }

  return {
    async createCoach(input): Promise<Coach> {
      const coach = { id: crypto.randomUUID(), email: input.email.trim().toLowerCase(),
        password_hash: input.passwordHash, display_name: input.displayName.trim(), created_at: now() };
      await db.batch([
        statement(`INSERT INTO coaches (id, email, password_hash, display_name, created_at) VALUES (?, ?, ?, ?, ?)`,
          coach.id, coach.email, coach.password_hash, coach.display_name, coach.created_at),
        statement(`INSERT INTO agent_versions (coach_id, version, persona, playbook, context, created_at)
          VALUES (?, 1, '', '', '', ?)`, coach.id, coach.created_at),
        statement(`INSERT INTO agents (coach_id, persona, playbook, context, updated_at, version_id)
          SELECT ?1, '', '', '', ?2, id FROM agent_versions WHERE coach_id = ?1 AND version = 1`, coach.id, coach.created_at),
      ]);
      return coach;
    },
    async coachByEmail(email) {
      return first<Coach>("SELECT * FROM coaches WHERE email = ?", email.trim().toLowerCase());
    },
    async coachById(id) {
      return first<Coach>("SELECT * FROM coaches WHERE id = ?", id);
    },
    async createSession(coachId) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      await all("INSERT INTO sessions (id, coach_id, created_at) VALUES (?, ?, ?)", id, coachId, now());
      return id;
    },
    async coachForSession(sessionId) {
      return first<Coach>(`SELECT c.* FROM coaches c JOIN sessions s ON c.id = s.coach_id WHERE s.id = ?`, sessionId);
    },
    async deleteSession(sessionId) {
      await all("DELETE FROM sessions WHERE id = ?", sessionId);
    },
    getAgent,
    async saveAgent(coachId, fields: Fields) {
      await db.batch([
        statement(`INSERT INTO agent_versions (coach_id, version, persona, playbook, context, created_at)
          SELECT ?1, (SELECT COALESCE(MAX(version), 0) + 1 FROM agent_versions WHERE coach_id = ?1), ?2, ?3, ?4, ?5
          FROM agents WHERE coach_id = ?1 AND (persona <> ?2 OR playbook <> ?3 OR context <> ?4)`,
          coachId, fields.persona, fields.playbook, fields.context, now()),
        updateAgent(coachId),
      ]);
    },
    async getAgentVersion(coachId, id) {
      return first<AgentVersion>("SELECT * FROM agent_versions WHERE coach_id = ? AND id = ?", coachId, id);
    },
    async countAgentVersions(coachId) {
      return (await first<{ total: number }>("SELECT COUNT(*) AS total FROM agent_versions WHERE coach_id = ?", coachId))!.total;
    },
    async listAgentVersions(coachId, limit = 20, offset = 0) {
      return all<AgentVersionResults>(`
        WITH page AS (
          SELECT * FROM agent_versions WHERE coach_id = ? ORDER BY version DESC LIMIT ? OFFSET ?
        )
        SELECT v.*,
          COUNT(CASE WHEN m.mode = 'ranked' THEN 1 END) AS rankedPlayed,
          COUNT(CASE WHEN m.mode = 'ranked' AND m.winner_seat = s.seat THEN 1 END) AS rankedWins,
          COUNT(CASE WHEN m.mode = 'ranked' AND m.winner_seat <> s.seat THEN 1 END) AS rankedLosses,
          COUNT(CASE WHEN m.mode = 'ranked' AND m.result = 'draw' THEN 1 END) AS rankedDraws,
          COUNT(CASE WHEN m.mode = 'practice' THEN 1 END) AS practicePlayed,
          COUNT(CASE WHEN m.mode = 'practice' AND m.winner_seat = s.seat THEN 1 END) AS practiceWins,
          COUNT(CASE WHEN m.mode = 'practice' AND m.winner_seat <> s.seat THEN 1 END) AS practiceLosses,
          COUNT(CASE WHEN m.mode = 'practice' AND m.result = 'draw' THEN 1 END) AS practiceDraws
        FROM page v
        LEFT JOIN seats s ON s.coach_id = v.coach_id AND json_extract(s.snapshot_json, '$.versionId') = v.id
        LEFT JOIN matches m ON m.id = s.match_id AND m.status = 'finished'
        GROUP BY v.id ORDER BY v.version DESC`, coachId, limit, offset);
    },
    async restoreAgentVersion(coachId, id) {
      const results = await db.batch([
        statement(`INSERT INTO agent_versions (coach_id, version, persona, playbook, context, created_at)
          SELECT v.coach_id, (SELECT MAX(version) + 1 FROM agent_versions WHERE coach_id = ?1),
            v.persona, v.playbook, v.context, ?3
          FROM agent_versions v JOIN agents a ON a.coach_id = v.coach_id
          WHERE v.coach_id = ?1 AND v.id = ?2 AND
            (a.persona <> v.persona OR a.playbook <> v.playbook OR a.context <> v.context)`, coachId, id, now()),
        updateAgent(coachId),
        statement(`SELECT v.id FROM agent_versions v JOIN agents a ON a.coach_id = v.coach_id
          WHERE v.coach_id = ? AND v.id = ?`, coachId, id),
      ]);
      return results[2].results.length > 0;
    },
    async createPracticeMatch(coachId, gameId, engine = "demo") {
      const id = crypto.randomUUID();
      const deadline = beforeActivate ? await beforeActivate(id) : null;
      const stamp = now();
      const bot: Snapshot = {
        persona: "Deterministic baseline practice opponent.",
        playbook: "Choose legal actions using the game's fixed baseline strategy.",
        context: "Practice only; no model or coach configuration.", results: [],
      };
      const results = await db.batch([
        statement(`INSERT INTO matches (id, game_id, engine, mode, status, first_seat, created_at, started_at)
          SELECT ?1, ?2, ?6, 'practice', 'active', ?3, ?4, ?4
          WHERE (?7 IS NULL OR unixepoch() * 1000 < ?7)
            AND ?5 <> ${practiceId} AND EXISTS (SELECT 1 FROM coaches c JOIN agents a ON a.coach_id = c.id WHERE c.id = ?5)`,
          id, gameId, crypto.getRandomValues(new Uint8Array(1))[0] % 2, stamp, coachId, engine, deadline),
        statement(`INSERT INTO seats (match_id, seat, coach_id, snapshot_json)
          SELECT ?1, 0, ?2, ${snapshotSql("?2")} WHERE EXISTS (SELECT 1 FROM matches WHERE id = ?1)`, id, coachId),
        statement(`INSERT INTO seats (match_id, seat, coach_id, snapshot_json)
          SELECT ?1, 1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM matches WHERE id = ?1)`, id, PRACTICE_COACH_ID, JSON.stringify(bot)),
        statement(`INSERT INTO events (match_id, seq, type, payload_json, created_at)
          SELECT ?1, 1, 'seated', json_object('seat', 0, 'displayName', display_name), ?3
          FROM coaches WHERE id = ?2 AND EXISTS (SELECT 1 FROM matches WHERE id = ?1)`, id, coachId, stamp),
        eventInsert(id, "seated", { seat: 1, displayName: PRACTICE_NAME }, stamp, true),
        statement("SELECT * FROM matches WHERE id = ?", id),
      ]);
      const match = results[5].results[0] as MatchRow | undefined;
      if (!match) throw new Error(deadline !== null && deadline <= Date.now() ? "Match activation expired." : "Coach not found.");
      return match;
    },
    async createMatch(coachId, gameId, engine = "demo") {
      const id = crypto.randomUUID();
      const stamp = now();
      const results = await db.batch([
        statement(`INSERT INTO matches (id, game_id, engine, status, created_at) VALUES (?, ?, ?, 'waiting', ?)`, id, gameId, engine, stamp),
        statement(`INSERT INTO seats (match_id, seat, coach_id, snapshot_json) VALUES (?, 0, ?, '{}')`, id, coachId),
        statement(`INSERT INTO events (match_id, seq, type, payload_json, created_at)
          VALUES (?1, 1, 'seated', json_object('seat', 0, 'displayName', COALESCE((SELECT display_name FROM coaches WHERE id = ?2), '')), ?3)`,
          id, coachId, stamp),
        statement("SELECT * FROM matches WHERE id = ?", id),
      ]);
      return results[3].results[0] as MatchRow;
    },
    getMatch,
    async hasAIAllowance(reservedMicros) {
      if (!Number.isSafeInteger(reservedMicros) || reservedMicros <= 0 || reservedMicros > AI_BUDGET_MICROS) return false;
      const row = await first<{ available: number }>(`SELECT COUNT(*) < ? AND COALESCE(SUM(reserved_micros), 0) + ? <= ? AS available
        FROM ai_requests`, AI_REQUEST_LIMIT, reservedMicros, AI_BUDGET_MICROS);
      return row?.available === 1;
    },
    async reserveAIRequest(matchId, reservedMicros) {
      if (!Number.isSafeInteger(reservedMicros) || reservedMicros <= 0 || reservedMicros > AI_BUDGET_MICROS) return false;
      const result = await statement(`INSERT INTO ai_requests (match_id, reserved_micros)
        SELECT ?1, ?2
        WHERE EXISTS (SELECT 1 FROM matches WHERE id = ?1 AND status = 'active' AND mode = 'practice' AND engine = 'ai')
          AND (SELECT COUNT(*) < ?3 AND COALESCE(SUM(reserved_micros), 0) + ?2 <= ?4 FROM ai_requests)
          AND (SELECT COUNT(*) FROM ai_requests WHERE match_id = ?1) < ?5`,
        matchId, reservedMicros, AI_REQUEST_LIMIT, AI_BUDGET_MICROS, AI_MATCH_REQUEST_LIMIT).all();
      return result.meta.changes === 1;
    },
    async seats(matchId) {
      return all("SELECT * FROM seats WHERE match_id = ? ORDER BY seat", matchId);
    },
    events,
    async parsedEvents(matchId) {
      return (await events(matchId)).map(event => ({ ...event, payload: JSON.parse(event.payload_json) as Record<string, unknown> }));
    },
    async joinMatch(matchId, coachId) {
      let deadline: number | null = null;
      if (beforeActivate) {
        // Avoid creating coordinators for arbitrary IDs or rejected invitations.
        // The batch below still arbitrates concurrent joins atomically.
        const candidate = await first<{ status: string; host: string }>(
          "SELECT m.status, s.coach_id AS host FROM matches m JOIN seats s ON s.match_id = m.id AND s.seat = 0 WHERE m.id = ?", matchId);
        if (!candidate) return { ok: false, error: "Match not found." };
        if (candidate.status !== "waiting") return { ok: false, error: "Match is not open." };
        if (candidate.host === coachId) return { ok: false, error: "You are already in this match." };
        deadline = await beforeActivate(matchId);
      }
      const stamp = now();
      const results = await db.batch([
        statement(`SELECT CASE
          WHEN NOT EXISTS (SELECT 1 FROM matches WHERE id = ?1) THEN 'Match not found.'
          WHEN (SELECT status FROM matches WHERE id = ?1) <> 'waiting' THEN 'Match is not open.'
          WHEN EXISTS (SELECT 1 FROM seats WHERE match_id = ?1 AND coach_id = ?2) THEN 'You are already in this match.'
          WHEN (SELECT COUNT(*) FROM seats WHERE match_id = ?1) <> 1 THEN 'Match is not open.'
          ELSE NULL END AS error`, matchId, coachId),
        statement(`INSERT INTO seats (match_id, seat, coach_id, snapshot_json)
          SELECT ?1, 1, ?2, ${snapshotSql("?2")}
          WHERE (?3 IS NULL OR unixepoch() * 1000 < ?3)
            AND EXISTS (SELECT 1 FROM matches WHERE id = ?1 AND status = 'waiting')
            AND NOT EXISTS (SELECT 1 FROM seats WHERE match_id = ?1 AND coach_id = ?2)
            AND (SELECT COUNT(*) FROM seats WHERE match_id = ?1) = 1`, matchId, coachId, deadline),
        statement(`UPDATE seats SET snapshot_json = ${snapshotSql("seats.coach_id")}
          WHERE match_id = ?1 AND seat = 0 AND changes() = 1`, matchId),
        statement(`UPDATE matches SET status = 'active', first_seat = ?2, started_at = ?3
          WHERE id = ?1 AND status = 'waiting' AND changes() = 1`,
          matchId, crypto.getRandomValues(new Uint8Array(1))[0] % 2, stamp),
        statement(`INSERT INTO events (match_id, seq, type, payload_json, created_at)
          SELECT ?1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE match_id = ?1), 'seated',
            json_object('seat', 1, 'displayName', COALESCE((SELECT display_name FROM coaches WHERE id = ?2), '')), ?3
          WHERE changes() = 1`, matchId, coachId, stamp),
      ]);
      const error = (results[0].results[0] as { error: string | null }).error;
      if (error) return { ok: false, error };
      if (!results[1].meta.changes) return { ok: false, error: "Match activation timed out. Please try again in about 30 seconds." };
      return { ok: true };
    },
    async appendEvent(matchId, type, payload) {
      return (await eventInsert(matchId, type, payload, now()).all<EventRow>()).results[0];
    },
    async snapshotFor(coachId) {
      const row = await first<{ snapshot: string }>(`SELECT ${snapshotSql("?1")} AS snapshot`, coachId);
      return JSON.parse(row!.snapshot) as Snapshot;
    },
    async finishMatch(input) {
      const stamp = now();
      const payload = { result: input.result, winnerSeat: input.winnerSeat,
        forfeitSeat: input.forfeitSeat ?? null, forfeitCause: input.forfeitCause ?? "" };
      const results = await db.batch([
        statement(`UPDATE matches SET status = 'finished', result = ?2, winner_seat = ?3,
          forfeit_seat = ?4, forfeit_cause = ?5, ended_at = ?6 WHERE id = ?1 AND status = 'active'`,
          input.matchId, payload.result, payload.winnerSeat, payload.forfeitSeat, payload.forfeitCause, stamp),
        eventInsert(input.matchId, "result", payload, stamp, true),
        statement(`SELECT * FROM events WHERE match_id = ? AND type = 'result' ORDER BY seq DESC LIMIT 1`, input.matchId),
      ]);
      const event = results[2].results[0] as EventRow | undefined;
      if (!event) throw new Error("Match is not active.");
      return event;
    },
    async rankings(input) {
      const from = `FROM matches m JOIN seats s ON s.match_id = m.id JOIN coaches c ON c.id = s.coach_id
        WHERE m.status = 'finished' AND m.mode = 'ranked'${input.gameId === undefined ? "" : " AND m.game_id = ?3"}`;
      const values = input.gameId === undefined ? [input.limit, input.offset] : [input.limit, input.offset, input.gameId];
      const results = await db.batch([
        statement(`WITH totals AS (
          SELECT c.id AS coachId, c.display_name AS displayName, COUNT(*) AS played,
            SUM(CASE WHEN m.winner_seat = s.seat THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN m.winner_seat <> s.seat THEN 1 ELSE 0 END) AS losses,
            SUM(CASE WHEN m.result = 'draw' THEN 1 ELSE 0 END) AS draws,
            SUM(CASE WHEN m.result = 'forfeit' AND m.forfeit_seat = s.seat THEN 1 ELSE 0 END) AS forfeits
          ${from} GROUP BY c.id
        ), ranked AS (
          SELECT coachId, displayName, played, wins, losses, draws, forfeits,
            RANK() OVER (ORDER BY wins DESC, 1.0 * wins / played DESC, played DESC) AS rank FROM totals
        ) SELECT coachId, displayName, played, wins, losses, draws, forfeits, rank FROM ranked
          ORDER BY rank, displayName COLLATE NOCASE, coachId LIMIT ?1 OFFSET ?2`, ...values),
        statement(`SELECT COUNT(DISTINCT c.id) AS total ${from.replace("?3", "?1")}`,
          ...(input.gameId === undefined ? [] : [input.gameId])),
      ]);
      return { rows: results[0].results as RankingRow[], total: (results[1].results[0] as { total: number }).total };
    },
    async coachMatches(coachId) {
      return all<CoachMatch>(`SELECT m.id, m.game_id AS gameId, m.mode, m.engine, m.status, m.result,
        m.winner_seat AS winnerSeat, m.forfeit_seat AS forfeitSeat, m.forfeit_cause AS forfeitCause,
        mine.seat AS mySeat, ${opponentName} AS opponentName,
        m.created_at AS createdAt, m.started_at AS startedAt, m.ended_at AS endedAt
        FROM matches m JOIN seats mine ON mine.match_id = m.id AND mine.coach_id = ?1
        LEFT JOIN seats other ON other.match_id = m.id AND other.seat <> mine.seat
        LEFT JOIN coaches opponent ON opponent.id = other.coach_id
        WHERE m.status IN ('active', 'waiting', 'finished')
        ORDER BY CASE m.status WHEN 'active' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END,
          COALESCE(m.ended_at, m.started_at, m.created_at) DESC, m.id DESC`, coachId);
    },
    async record(coachId) {
      return (await all<MatchRow & { line: string; opponent: string }>(historySql("?1"), coachId))
        .map(({ line, opponent, ...match }) => ({ match, line, opponent }));
    },
    async activeMatchIds() {
      return (await all<{ id: string }>("SELECT id FROM matches WHERE status = 'active'")).map(row => row.id);
    },
  };
}
