CREATE TABLE charges (
  id             TEXT PRIMARY KEY,
  merchant_id    TEXT NOT NULL,
  amount_minor   INTEGER NOT NULL CHECK (amount_minor > 0),
  currency       TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('captured', 'refunded')),
  captured_minor INTEGER NOT NULL DEFAULT 0,
  refunded_minor INTEGER NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  created_at     TEXT NOT NULL
);
CREATE INDEX charges_merchant ON charges (merchant_id, created_at);

-- transactional outbox (ADR-0003): written in the same transaction as the business row
CREATE TABLE outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        TEXT NOT NULL UNIQUE,
  event_type      TEXT NOT NULL,
  event_version   INTEGER NOT NULL,
  aggregate_id    TEXT NOT NULL,
  payload         TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  published_at    INTEGER,
  last_error      TEXT
);
CREATE INDEX outbox_pending ON outbox (published_at, next_attempt_at);

CREATE TABLE ledger_entries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  source_event_id TEXT NOT NULL,
  charge_id       TEXT NOT NULL,
  account         TEXT NOT NULL,
  direction       TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount_minor    INTEGER NOT NULL CHECK (amount_minor > 0),
  currency        TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);

-- consumer-side idempotency for the settlement worker
CREATE TABLE processed_events (
  event_id     TEXT PRIMARY KEY,
  processed_at INTEGER NOT NULL
);
