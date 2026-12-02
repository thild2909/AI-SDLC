CREATE TABLE refunds (
  id           TEXT PRIMARY KEY,
  charge_id    TEXT NOT NULL REFERENCES charges (id),
  merchant_id  TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency     TEXT NOT NULL,
  reason       TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);
CREATE INDEX refunds_charge ON refunds (charge_id);
