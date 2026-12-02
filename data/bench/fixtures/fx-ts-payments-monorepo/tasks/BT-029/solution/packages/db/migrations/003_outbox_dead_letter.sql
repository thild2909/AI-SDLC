-- ADR-0007: events that exhausted their retries are moved here (and removed from outbox).
CREATE TABLE outbox_dead_letter (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  outbox_id        INTEGER NOT NULL,
  event_id         TEXT NOT NULL UNIQUE,
  event_type       TEXT NOT NULL,
  event_version    INTEGER NOT NULL,
  aggregate_id     TEXT NOT NULL,
  payload          TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  attempts         INTEGER NOT NULL,
  last_error       TEXT,
  dead_lettered_at INTEGER NOT NULL
);
