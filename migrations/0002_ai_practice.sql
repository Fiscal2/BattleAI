ALTER TABLE matches ADD COLUMN engine TEXT NOT NULL DEFAULT 'demo' CHECK (engine IN ('demo', 'ai'));

-- Lifetime reservations intentionally have no cascading match foreign key.
CREATE TABLE ai_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  reserved_micros INTEGER NOT NULL CHECK (typeof(reserved_micros) = 'integer' AND reserved_micros > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX ai_requests_match_id ON ai_requests (match_id);
CREATE TRIGGER ai_requests_no_update BEFORE UPDATE ON ai_requests
BEGIN
  SELECT RAISE(ABORT, 'AI request reservations are append-only.');
END;
CREATE TRIGGER ai_requests_no_delete BEFORE DELETE ON ai_requests
BEGIN
  SELECT RAISE(ABORT, 'AI request reservations are append-only.');
END;
