CREATE TABLE webhook_endpoints (
  id          TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  url         TEXT NOT NULL,
  events      TEXT NOT NULL,           -- JSON array of event types
  secret_ref  TEXT NOT NULL,           -- packages/crypto envelope (env1.*), never the plaintext secret
  created_at  TEXT NOT NULL,
  deleted_at  TEXT
);
CREATE INDEX webhook_endpoints_merchant ON webhook_endpoints (merchant_id);

-- one row per (endpoint, event); attempts follow the backoff schedule in apps/worker/src/webhooks/deliver.ts
CREATE TABLE webhook_deliveries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint_id     TEXT NOT NULL REFERENCES webhook_endpoints (id),
  event_id        TEXT NOT NULL,
  payload         TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_status     INTEGER,
  last_error      TEXT,
  delivered_at    INTEGER,
  UNIQUE (endpoint_id, event_id)
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (status, next_attempt_at);

CREATE TABLE webhook_attempts (
  delivery_id  INTEGER NOT NULL REFERENCES webhook_deliveries (id),
  attempt      INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL,
  http_status  INTEGER,
  error        TEXT,
  PRIMARY KEY (delivery_id, attempt)
);

-- fan-out cursor over the outbox (last outbox.id turned into deliveries)
CREATE TABLE webhook_fanout_cursor (
  name           TEXT PRIMARY KEY,
  last_outbox_id INTEGER NOT NULL
);
