CREATE TABLE settlement_reports (
  merchant_id  TEXT NOT NULL,
  period       TEXT NOT NULL,
  body         TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  PRIMARY KEY (merchant_id, period)
);
