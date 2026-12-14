-- Empty deployment schema only. No local accounts, sessions, or match data.

CREATE TABLE coaches (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE agents (
  coach_id TEXT PRIMARY KEY,
  persona TEXT NOT NULL,
  playbook TEXT NOT NULL,
  context TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version_id INTEGER NOT NULL REFERENCES agent_versions(id)
);
CREATE TABLE agent_versions (
  id INTEGER PRIMARY KEY,
  coach_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  persona TEXT NOT NULL,
  playbook TEXT NOT NULL,
  context TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (coach_id, version)
);
CREATE TABLE matches (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'ranked' CHECK (mode IN ('ranked', 'practice')),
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
CREATE TABLE seats (
  match_id TEXT NOT NULL,
  seat INTEGER NOT NULL,
  coach_id TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  PRIMARY KEY (match_id, seat)
);
CREATE TABLE events (
  match_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (match_id, seq)
);

CREATE INDEX seats_coach_version ON seats (coach_id, json_extract(snapshot_json, '$.versionId'), match_id);
CREATE INDEX agent_versions_owner_id ON agent_versions (coach_id, id);

-- Bound the demo workload atomically across all sessions and match Durable Objects.
CREATE INDEX matches_status ON matches (status);
CREATE TRIGGER matches_active_limit_insert BEFORE INSERT ON matches
WHEN NEW.status = 'active' AND (SELECT COUNT(*) FROM matches WHERE status = 'active') >= 20
BEGIN
  SELECT RAISE(ABORT, 'Demo active match limit reached. Try again after a match finishes.');
END;
CREATE TRIGGER matches_active_limit_update BEFORE UPDATE OF status ON matches
WHEN NEW.status = 'active' AND OLD.status <> 'active'
  AND (SELECT COUNT(*) FROM matches WHERE status = 'active') >= 20
BEGIN
  SELECT RAISE(ABORT, 'Demo active match limit reached. Try again after a match finishes.');
END;
CREATE TRIGGER seats_coach_pending_limit BEFORE INSERT ON seats
WHEN NEW.coach_id <> 'practice-opponent'
  AND EXISTS (SELECT 1 FROM matches WHERE id = NEW.match_id AND status IN ('waiting', 'active'))
  AND (SELECT COUNT(*) FROM seats s JOIN matches m ON m.id = s.match_id
       WHERE s.coach_id = NEW.coach_id AND m.status IN ('waiting', 'active')) >= 3
BEGIN
  SELECT RAISE(ABORT, 'Demo pending match limit reached. Try again after a match finishes.');
END;
