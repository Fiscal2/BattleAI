import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type { GameId, Seat } from "../rules/types.js";

import { AI_BUDGET_MICROS, AI_MATCH_REQUEST_LIMIT, AI_REQUEST_LIMIT, PRACTICE_COACH_ID, PRACTICE_NAME } from "./contract.js";
export { PRACTICE_COACH_ID, PRACTICE_NAME } from "./contract.js";

export type Coach = {
  id: string;
  email: string;
  password_hash: string;
  display_name: string;
  created_at: string;
};

export type RankingRow = {
  coachId: string;
  displayName: string;
  played: number;
  wins: number;
  losses: number;
  draws: number;
  forfeits: number;
  rank: number;
};

export type AgentRow = {
  coach_id: string;
  version_id: number;
  persona: string;
  playbook: string;
  context: string;
  updated_at: string;
};

export type AgentVersion = {
  id: number;
  coach_id: string;
  version: number;
  persona: string;
  playbook: string;
  context: string;
  created_at: string;
};

export type AgentVersionResults = AgentVersion & {
  rankedPlayed: number;
  rankedWins: number;
  rankedLosses: number;
  rankedDraws: number;
  practicePlayed: number;
  practiceWins: number;
  practiceLosses: number;
  practiceDraws: number;
};

export type MatchRow = {
  id: string;
  game_id: GameId;
  mode: "ranked" | "practice";
  engine: "demo" | "ai";
  status: "waiting" | "active" | "finished";
  first_seat: Seat | null;
  result: "" | "decided" | "draw" | "forfeit";
  winner_seat: Seat | null;
  forfeit_seat: Seat | null;
  forfeit_cause: "" | "invalid_action" | "model_error" | "budget_exhausted";
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
};

export type CoachMatch = {
  id: string;
  gameId: GameId;
  mode: MatchRow["mode"];
  engine: MatchRow["engine"];
  status: MatchRow["status"];
  result: MatchRow["result"];
  winnerSeat: Seat | null;
  forfeitSeat: Seat | null;
  forfeitCause: MatchRow["forfeit_cause"];
  mySeat: Seat;
  opponentName: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
};

export type SeatRow = {
  match_id: string;
  seat: Seat;
  coach_id: string;
  snapshot_json: string;
};

export type EventRow = {
  match_id: string;
  seq: number;
  type: "seated" | "action" | "result";
  payload_json: string;
  created_at: string;
};

export type Snapshot = {
  versionId?: number;
  persona: string;
  playbook: string;
  context: string;
  results: string[];
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS coaches (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  coach_id TEXT PRIMARY KEY,
  persona TEXT NOT NULL,
  playbook TEXT NOT NULL,
  context TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_versions (
  id INTEGER PRIMARY KEY,
  coach_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  persona TEXT NOT NULL,
  playbook TEXT NOT NULL,
  context TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (coach_id, version)
);
CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL,
  status TEXT NOT NULL,
  first_seat INTEGER,
  result TEXT NOT NULL DEFAULT '',
  winner_seat INTEGER,
  forfeit_seat INTEGER,
  forfeit_cause TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS seats (
  match_id TEXT NOT NULL,
  seat INTEGER NOT NULL,
  coach_id TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  PRIMARY KEY (match_id, seat)
);
CREATE TABLE IF NOT EXISTS events (
  match_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (match_id, seq)
);
CREATE TABLE IF NOT EXISTS ai_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  reserved_micros INTEGER NOT NULL CHECK (typeof(reserved_micros) = 'integer' AND reserved_micros > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS ai_requests_match_id ON ai_requests (match_id);
CREATE TRIGGER IF NOT EXISTS ai_requests_no_update BEFORE UPDATE ON ai_requests
BEGIN
  SELECT RAISE(ABORT, 'AI request reservations are append-only.');
END;
CREATE TRIGGER IF NOT EXISTS ai_requests_no_delete BEFORE DELETE ON ai_requests
BEGIN
  SELECT RAISE(ABORT, 'AI request reservations are append-only.');
END;
`;

export function openStore(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  // Schema discovery and backfill share a write lock, including on concurrent opens.
  db.transaction(() => {
    db.exec(SCHEMA);
    const columns = (table: string) => (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(row => row.name);
    if (!columns("matches").includes("mode")) {
      db.exec("ALTER TABLE matches ADD COLUMN mode TEXT NOT NULL DEFAULT 'ranked' CHECK (mode IN ('ranked', 'practice'))");
    }
    if (!columns("matches").includes("engine")) {
      db.exec("ALTER TABLE matches ADD COLUMN engine TEXT NOT NULL DEFAULT 'ai' CHECK (engine IN ('demo', 'ai'))");
    }
    if (!columns("agents").includes("version_id")) {
      db.exec("ALTER TABLE agents ADD COLUMN version_id INTEGER REFERENCES agent_versions(id)");
    }
    db.exec(`
      INSERT INTO agent_versions (coach_id, version, persona, playbook, context, created_at)
      SELECT coach_id, 1, persona, playbook, context, updated_at FROM agents WHERE version_id IS NULL;
      UPDATE agents SET version_id = (
        SELECT id FROM agent_versions WHERE agent_versions.coach_id = agents.coach_id AND version = 1
      ) WHERE version_id IS NULL;
      CREATE INDEX IF NOT EXISTS seats_coach_version ON seats (coach_id, json_extract(snapshot_json, '$.versionId'), match_id);
      CREATE INDEX IF NOT EXISTS agent_versions_owner_id ON agent_versions (coach_id, id);
    `);
  }).immediate();
  const now = () => new Date().toISOString();

  const insertCoach = db.prepare(
    `INSERT INTO coaches (id, email, password_hash, display_name, created_at)
     VALUES (@id, @email, @password_hash, @display_name, @created_at)`,
  );
  const insertAgent = db.prepare(
    `INSERT INTO agents (coach_id, persona, playbook, context, updated_at, version_id)
     VALUES (?, '', '', '', ?, ?)`,
  );
  const insertVersion = db.prepare(
    `INSERT INTO agent_versions (coach_id, version, persona, playbook, context, created_at)
     VALUES (@coachId, (SELECT COALESCE(MAX(version), 0) + 1 FROM agent_versions WHERE coach_id = @coachId),
             @persona, @playbook, @context, @stamp)`,
  );

  function getAgent(coachId: string): AgentRow {
    return db.prepare(`SELECT * FROM agents WHERE coach_id = ?`).get(coachId) as AgentRow;
  }

  function getAgentVersion(coachId: string, id: number): AgentVersion | undefined {
    return db.prepare(`SELECT * FROM agent_versions WHERE coach_id = ? AND id = ?`).get(coachId, id) as AgentVersion | undefined;
  }

  const saveAgentTx = db.transaction((coachId: string, fields: { persona: string; playbook: string; context: string }) => {
    const current = getAgent(coachId);
    if (!current || (current.persona === fields.persona && current.playbook === fields.playbook && current.context === fields.context)) return;
    const stamp = now();
    const versionId = Number(insertVersion.run({ coachId, ...fields, stamp }).lastInsertRowid);
    db.prepare(
      `UPDATE agents SET persona = ?, playbook = ?, context = ?, updated_at = ?, version_id = ? WHERE coach_id = ?`,
    ).run(fields.persona, fields.playbook, fields.context, stamp, versionId, coachId);
  });

  function saveAgent(coachId: string, fields: { persona: string; playbook: string; context: string }) {
    saveAgentTx.immediate(coachId, fields);
  }

  function coachById(id: string): Coach | undefined {
    return db.prepare(`SELECT * FROM coaches WHERE id = ?`).get(id) as Coach | undefined;
  }

  function getMatch(id: string): MatchRow | undefined {
    const row = db.prepare(`SELECT * FROM matches WHERE id = ?`).get(id) as MatchRow | undefined;
    return row ? normalizeMatch(row) : undefined;
  }

  function seats(matchId: string): SeatRow[] {
    return db.prepare(`SELECT * FROM seats WHERE match_id = ? ORDER BY seat`).all(matchId) as SeatRow[];
  }

  function events(matchId: string): EventRow[] {
    return db
      .prepare(`SELECT * FROM events WHERE match_id = ? ORDER BY seq`)
      .all(matchId) as EventRow[];
  }

  function nextSeq(matchId: string): number {
    const row = db.prepare(`SELECT MAX(seq) AS seq FROM events WHERE match_id = ?`).get(matchId) as {
      seq: number | null;
    };
    return (row.seq ?? 0) + 1;
  }

  function appendEvent(matchId: string, type: EventRow["type"], payload: unknown): EventRow {
    const row: EventRow = {
      match_id: matchId,
      seq: nextSeq(matchId),
      type,
      payload_json: JSON.stringify(payload),
      created_at: now(),
    };
    db.prepare(
      `INSERT INTO events (match_id, seq, type, payload_json, created_at)
       VALUES (@match_id, @seq, @type, @payload_json, @created_at)`,
    ).run(row);
    return row;
  }

  function resultLines(coachId: string, limit: number): string[] {
    const rows = db
      .prepare(
        `SELECT m.* FROM matches m
         JOIN seats s ON s.match_id = m.id
         WHERE s.coach_id = ? AND m.status = 'finished'
         ORDER BY m.ended_at DESC
         LIMIT ?`,
      )
      .all(coachId, limit) as MatchRow[];
    return rows.map((match) => resultLine(normalizeMatch(match), coachId));
  }

  function resultLine(match: MatchRow, coachId: string): string {
    const seated = seats(match.id);
    const mine = seated.find((seat) => seat.coach_id === coachId);
    const opponent = seated.find((seat) => seat.coach_id !== coachId);
    const opponentName = opponent ? displayNameFor(opponent.coach_id) ?? "opponent" : "opponent";
    let word: "win" | "loss" | "draw" = "loss";
    if (match.result === "draw") word = "draw";
    else if (mine && match.winner_seat === mine.seat) word = "win";
    const prefix = match.mode === "practice" ? (match.engine === "demo" ? "Demo practice: " : "AI practice: ")
      : match.engine === "demo" ? "Demo: " : "";
    let line = `${prefix}${match.game_id}, ${opponentName}, ${word}`;
    if (word === "loss" && mine && match.forfeit_seat === mine.seat && match.forfeit_cause) {
      line += ` ${match.forfeit_cause}`;
    }
    return line;
  }

  function snapshotFor(coachId: string): Snapshot {
    const agent = getAgent(coachId);
    return {
      ...(agent ? { versionId: agent.version_id } : {}),
      persona: agent?.persona ?? "",
      playbook: agent?.playbook ?? "",
      context: agent?.context ?? "",
      results: resultLines(coachId, 10),
    };
  }

  function displayNameFor(coachId: string): string | undefined {
    return coachId === PRACTICE_COACH_ID ? PRACTICE_NAME : coachById(coachId)?.display_name;
  }

  const practiceTx = db.transaction((coachId: string, gameId: GameId, engine: MatchRow["engine"] = "ai"): MatchRow => {
    const coach = coachById(coachId);
    if (!coach || coachId === PRACTICE_COACH_ID || !getAgent(coachId)) throw new Error("Coach not found.");
    const id = randomUUID();
    const stamp = now();
    db.prepare(
      `INSERT INTO matches (id, game_id, engine, mode, status, first_seat, created_at, started_at)
       VALUES (?, ?, ?, 'practice', 'active', ?, ?, ?)`,
    ).run(id, gameId, engine, randomInt(2), stamp, stamp);
    const bot: Snapshot = {
      persona: "Deterministic baseline practice opponent.",
      playbook: "Choose legal actions using the game's fixed baseline strategy.",
      context: "Practice only; no model or coach configuration.",
      results: [],
    };
    const insertSeat = db.prepare(`INSERT INTO seats (match_id, seat, coach_id, snapshot_json) VALUES (?, ?, ?, ?)`);
    insertSeat.run(id, 0, coachId, JSON.stringify(snapshotFor(coachId)));
    insertSeat.run(id, 1, PRACTICE_COACH_ID, JSON.stringify(bot));
    appendEvent(id, "seated", { seat: 0, displayName: coach.display_name });
    appendEvent(id, "seated", { seat: 1, displayName: PRACTICE_NAME });
    return getMatch(id)!;
  });

  const joinTx = db.transaction((matchId: string, coachId: string): { ok: true } | { ok: false; error: string } => {
    const match = getMatch(matchId);
    if (!match) return { ok: false, error: "Match not found." };
    if (match.status !== "waiting") return { ok: false, error: "Match is not open." };
    const seated = seats(matchId);
    if (seated.some((seat) => seat.coach_id === coachId)) return { ok: false, error: "You are already in this match." };
    if (seated.length !== 1) return { ok: false, error: "Match is not open." };
    const firstSeat = randomInt(2) as Seat;
    const stamp = now();
    for (const seat of seated) {
      db.prepare(`UPDATE seats SET snapshot_json = ? WHERE match_id = ? AND seat = ?`).run(
        JSON.stringify(snapshotFor(seat.coach_id)),
        matchId,
        seat.seat,
      );
    }
    const joiner: Snapshot = snapshotFor(coachId);
    db.prepare(
      `INSERT INTO seats (match_id, seat, coach_id, snapshot_json) VALUES (?, 1, ?, ?)`,
    ).run(matchId, coachId, JSON.stringify(joiner));
    db.prepare(
      `UPDATE matches SET status = 'active', first_seat = ?, started_at = ? WHERE id = ?`,
    ).run(firstSeat, stamp, matchId);
    appendEvent(matchId, "seated", {
      seat: 1,
      displayName: coachById(coachId)?.display_name ?? "",
    });
    return { ok: true };
  });

  return {
    db,
    close: () => db.close(),
    createCoach(input: { email: string; displayName: string; passwordHash: string }): Coach {
      const coach: Coach = {
        id: randomUUID(),
        email: input.email.trim().toLowerCase(),
        password_hash: input.passwordHash,
        display_name: input.displayName.trim(),
        created_at: now(),
      };
      db.transaction(() => {
        insertCoach.run(coach);
        const versionId = Number(insertVersion.run({ coachId: coach.id, persona: "", playbook: "", context: "", stamp: coach.created_at }).lastInsertRowid);
        insertAgent.run(coach.id, coach.created_at, versionId);
      }).immediate();
      return coach;
    },
    coachByEmail(email: string): Coach | undefined {
      return db.prepare(`SELECT * FROM coaches WHERE email = ?`).get(email.trim().toLowerCase()) as Coach | undefined;
    },
    coachById,
    createSession(coachId: string): string {
      const id = randomBytes(32).toString("base64url");
      db.prepare(`INSERT INTO sessions (id, coach_id, created_at) VALUES (?, ?, ?)`).run(id, coachId, now());
      return id;
    },
    coachForSession(sessionId: string): Coach | undefined {
      const row = db.prepare(`SELECT coach_id FROM sessions WHERE id = ?`).get(sessionId) as
        | { coach_id: string }
        | undefined;
      return row ? coachById(row.coach_id) : undefined;
    },
    deleteSession(sessionId: string) {
      db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId);
    },
    getAgent,
    saveAgent,
    getAgentVersion,
    countAgentVersions(coachId: string): number {
      return (db.prepare(`SELECT COUNT(*) AS total FROM agent_versions WHERE coach_id = ?`).get(coachId) as { total: number }).total;
    },
    listAgentVersions(coachId: string, limit = 20, offset = 0): AgentVersionResults[] {
      return db.prepare(`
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
        GROUP BY v.id ORDER BY v.version DESC
      `).all(coachId, limit, offset) as AgentVersionResults[];
    },
    restoreAgentVersion(coachId: string, id: number): boolean {
      return db.transaction(() => {
        const version = getAgentVersion(coachId, id);
        if (!version || !getAgent(coachId)) return false;
        saveAgent(coachId, { persona: version.persona, playbook: version.playbook, context: version.context });
        return true;
      }).immediate();
    },
    createPracticeMatch: practiceTx.immediate,
    createMatch(coachId: string, gameId: GameId, engine: MatchRow["engine"] = "ai"): MatchRow {
      const id = randomUUID();
      const stamp = now();
      const coach = coachById(coachId);
      db.prepare(
        `INSERT INTO matches (id, game_id, engine, status, result, forfeit_cause, created_at)
         VALUES (?, ?, ?, 'waiting', '', '', ?)`,
      ).run(id, gameId, engine, stamp);
      db.prepare(
        `INSERT INTO seats (match_id, seat, coach_id, snapshot_json) VALUES (?, 0, ?, '{}')`,
      ).run(id, coachId);
      appendEvent(id, "seated", { seat: 0, displayName: coach?.display_name ?? "" });
      return getMatch(id)!;
    },
    getMatch,
    hasAIAllowance(reservedMicros: number): boolean {
      if (!Number.isSafeInteger(reservedMicros) || reservedMicros <= 0 || reservedMicros > AI_BUDGET_MICROS) return false;
      const row = db.prepare(`SELECT COUNT(*) < ? AND COALESCE(SUM(reserved_micros), 0) + ? <= ? AS available
        FROM ai_requests`).get(AI_REQUEST_LIMIT, reservedMicros, AI_BUDGET_MICROS) as { available: number };
      return row.available === 1;
    },
    reserveAIRequest(matchId: string, reservedMicros: number): boolean {
      if (!Number.isSafeInteger(reservedMicros) || reservedMicros <= 0 || reservedMicros > AI_BUDGET_MICROS) return false;
      return db.prepare(`INSERT INTO ai_requests (match_id, reserved_micros)
        SELECT @matchId, @reservedMicros
        WHERE EXISTS (SELECT 1 FROM matches WHERE id = @matchId AND status = 'active' AND mode = 'practice' AND engine = 'ai')
          AND (SELECT COUNT(*) < @requestLimit AND COALESCE(SUM(reserved_micros), 0) + @reservedMicros <= @budgetMicros FROM ai_requests)
          AND (SELECT COUNT(*) FROM ai_requests WHERE match_id = @matchId) < @matchLimit`
      ).run({ matchId, reservedMicros, requestLimit: AI_REQUEST_LIMIT, budgetMicros: AI_BUDGET_MICROS, matchLimit: AI_MATCH_REQUEST_LIMIT }).changes === 1;
    },
    seats,
    events,
    parsedEvents(matchId: string): Array<EventRow & { payload: Record<string, unknown> }> {
      return events(matchId).map((event) => ({
        ...event,
        payload: JSON.parse(event.payload_json) as Record<string, unknown>,
      }));
    },
    joinMatch: joinTx,
    appendEvent,
    snapshotFor,
    finishMatch(input: {
      matchId: string;
      result: "decided" | "draw" | "forfeit";
      winnerSeat: Seat | null;
      forfeitSeat?: Seat;
      forfeitCause?: "invalid_action" | "model_error" | "budget_exhausted";
    }): EventRow {
      const write = db.transaction(() => {
        const stamp = now();
        const event = appendEvent(input.matchId, "result", {
          result: input.result,
          winnerSeat: input.winnerSeat,
          forfeitSeat: input.forfeitSeat ?? null,
          forfeitCause: input.forfeitCause ?? "",
        });
        db.prepare(
          `UPDATE matches
           SET status = 'finished', result = ?, winner_seat = ?, forfeit_seat = ?, forfeit_cause = ?, ended_at = ?
           WHERE id = ?`,
        ).run(
          input.result,
          input.winnerSeat,
          input.forfeitSeat ?? null,
          input.forfeitCause ?? "",
          stamp,
          input.matchId,
        );
        return event;
      });
      return write();
    },
    rankings(input: { gameId?: GameId; limit: number; offset: number }): { rows: RankingRow[]; total: number } {
      const from = `FROM matches m
                    JOIN seats s ON s.match_id = m.id
                    JOIN coaches c ON c.id = s.coach_id
                    WHERE m.status = 'finished' AND m.mode = 'ranked'${input.gameId === undefined ? "" : " AND m.game_id = @gameId"}`;
      const filter = input.gameId === undefined ? {} : { gameId: input.gameId };
      const read = db.transaction(() => {
        const rows = db.prepare(
          `WITH totals AS (
             SELECT c.id AS coachId, c.display_name AS displayName, COUNT(*) AS played,
                    SUM(CASE WHEN m.winner_seat = s.seat THEN 1 ELSE 0 END) AS wins,
                    SUM(CASE WHEN m.winner_seat <> s.seat THEN 1 ELSE 0 END) AS losses,
                    SUM(CASE WHEN m.result = 'draw' THEN 1 ELSE 0 END) AS draws,
                    SUM(CASE WHEN m.result = 'forfeit' AND m.forfeit_seat = s.seat THEN 1 ELSE 0 END) AS forfeits
             ${from}
             GROUP BY c.id
           ), ranked AS (
             SELECT coachId, displayName, played, wins, losses, draws, forfeits,
                    RANK() OVER (ORDER BY wins DESC, 1.0 * wins / played DESC, played DESC) AS rank
             FROM totals
           )
           SELECT coachId, displayName, played, wins, losses, draws, forfeits, rank
           FROM ranked
           ORDER BY rank, displayName COLLATE NOCASE, coachId
           LIMIT @limit OFFSET @offset`,
        ).all({ ...filter, limit: input.limit, offset: input.offset }) as RankingRow[];
        const { total } = db.prepare(`SELECT COUNT(DISTINCT c.id) AS total ${from}`).get(filter) as { total: number };
        return { rows, total };
      });
      return read();
    },
    coachMatches(coachId: string): CoachMatch[] {
      return db.prepare(
        `SELECT m.id, m.game_id AS gameId, m.mode, m.engine, m.status, m.result,
                m.winner_seat AS winnerSeat, m.forfeit_seat AS forfeitSeat,
                m.forfeit_cause AS forfeitCause, mine.seat AS mySeat,
                CASE WHEN other.coach_id = @practiceCoachId THEN @practiceName ELSE opponent.display_name END AS opponentName,
                m.created_at AS createdAt, m.started_at AS startedAt, m.ended_at AS endedAt
         FROM matches m
         JOIN seats mine ON mine.match_id = m.id AND mine.coach_id = @coachId
         LEFT JOIN seats other ON other.match_id = m.id AND other.seat <> mine.seat
         LEFT JOIN coaches opponent ON opponent.id = other.coach_id
         WHERE m.status IN ('active', 'waiting', 'finished')
         ORDER BY CASE m.status WHEN 'active' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END,
                  COALESCE(m.ended_at, m.started_at, m.created_at) DESC, m.id DESC`,
      ).all({ coachId, practiceCoachId: PRACTICE_COACH_ID, practiceName: PRACTICE_NAME }) as CoachMatch[];
    },
    record(coachId: string): Array<{ match: MatchRow; line: string; opponent: string }> {
      const rows = db
        .prepare(
          `SELECT m.* FROM matches m
           JOIN seats s ON s.match_id = m.id
           WHERE s.coach_id = ? AND m.status = 'finished'
           ORDER BY m.ended_at DESC`,
        )
        .all(coachId) as MatchRow[];
      return rows.map((row) => {
        const match = normalizeMatch(row);
        const opponentSeat = seats(match.id).find((seat) => seat.coach_id !== coachId);
        return {
          match,
          line: resultLine(match, coachId),
          opponent: opponentSeat ? displayNameFor(opponentSeat.coach_id) ?? "" : "",
        };
      });
    },
    activeMatchIds(): string[] {
      return (
        db.prepare(`SELECT id FROM matches WHERE status = 'active'`).all() as Array<{ id: string }>
      ).map((row) => row.id);
    },
  };
}

function normalizeMatch(row: MatchRow): MatchRow {
  return {
    ...row,
    first_seat: row.first_seat === null || row.first_seat === undefined ? null : (Number(row.first_seat) as Seat),
    winner_seat:
      row.winner_seat === null || row.winner_seat === undefined ? null : (Number(row.winner_seat) as Seat),
    forfeit_seat:
      row.forfeit_seat === null || row.forfeit_seat === undefined ? null : (Number(row.forfeit_seat) as Seat),
  };
}

export type Store = ReturnType<typeof openStore>;
