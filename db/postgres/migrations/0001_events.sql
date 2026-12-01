-- 0001 events: durable event log with per-tenant hash chain, idempotency keys, transactional outbox,
-- audit export cursor (docs/08 §4, §11; docs/03 §15.1).
--
-- Partitioning: event_log is RANGE-partitioned by occurred_at (PK must contain the partition key).
-- A DEFAULT partition catches everything so the table works out of the box (PGlite/dev/test).
-- In production a maintenance job calls events.ensure_month_partition(<month>) ahead of time
-- (e.g. for the next 3 months, daily via pg_cron / pg_partman) so new rows land in monthly partitions;
-- old monthly partitions are detached after the audit export + retention window.

CREATE TABLE events.event_log (
  seq bigserial NOT NULL,
  event_id text NOT NULL,
  tenant_id text NOT NULL,
  event_type text NOT NULL,
  event_version int NOT NULL,
  project_id text, work_item_id text, task_id text, execution_id text,
  actor text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  correlation_id text NOT NULL, causation_id text, idempotency_key text,
  payload jsonb NOT NULL, schema_ref text NOT NULL,
  prev_hash text NOT NULL, entry_hash text NOT NULL,
  PRIMARY KEY (tenant_id, seq, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE TABLE events.event_log_default PARTITION OF events.event_log DEFAULT;

CREATE INDEX event_log_event_id_idx ON events.event_log (tenant_id, event_id);
CREATE INDEX event_log_task_idx ON events.event_log (tenant_id, task_id, seq) WHERE task_id IS NOT NULL;
CREATE INDEX event_log_work_item_idx ON events.event_log (tenant_id, work_item_id, seq) WHERE work_item_id IS NOT NULL;
CREATE INDEX event_log_correlation_idx ON events.event_log (tenant_id, correlation_id, seq);

ALTER TABLE events.event_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events.event_log USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
-- Partitions are reachable directly by name, so they carry the same policy.
ALTER TABLE events.event_log_default ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events.event_log_default USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- Idempotency cannot be a unique index on the partitioned table (it would have to contain occurred_at).
CREATE TABLE events.idempotency_keys (
  tenant_id text NOT NULL, idempotency_key text NOT NULL, event_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, idempotency_key));
ALTER TABLE events.idempotency_keys ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events.idempotency_keys USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- Per-tenant chain head: serialises appends (SELECT ... FOR UPDATE) and detects truncation of the tail.
CREATE TABLE events.chain_heads (
  tenant_id text PRIMARY KEY,
  last_seq bigint NOT NULL DEFAULT 0,
  last_hash text NOT NULL,
  entry_count bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE events.chain_heads ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events.chain_heads USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE events.outbox (
  outbox_id bigserial PRIMARY KEY, tenant_id text NOT NULL, event_id text NOT NULL,
  topic text NOT NULL, payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  attempts int NOT NULL DEFAULT 0, last_error text);
CREATE INDEX outbox_unpublished_idx ON events.outbox (outbox_id) WHERE published_at IS NULL;
ALTER TABLE events.outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events.outbox USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- Audit export ledger (hourly export to S3 Object Lock): one row per exported batch.
CREATE TABLE events.audit_exports (
  export_id text PRIMARY KEY, tenant_id text NOT NULL,
  from_seq bigint NOT NULL, to_seq bigint NOT NULL, entry_count int NOT NULL,
  first_prev_hash text NOT NULL, last_entry_hash text NOT NULL,
  object_key text NOT NULL, content_sha256 text NOT NULL,
  exported_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, from_seq));
ALTER TABLE events.audit_exports ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events.audit_exports USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- Monthly partition helper for production (run by the migration/ops role, not aeip_app).
CREATE OR REPLACE FUNCTION events.ensure_month_partition(p_month date) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  start_d date := date_trunc('month', p_month)::date;
  end_d date := (date_trunc('month', p_month) + interval '1 month')::date;
  part text := format('event_log_%s', to_char(start_d, 'YYYYMM'));
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'events' AND c.relname = part) THEN
    EXECUTE format('CREATE TABLE events.%I PARTITION OF events.event_log FOR VALUES FROM (%L) TO (%L)', part, start_d, end_d);
    EXECUTE format('ALTER TABLE events.%I ENABLE ROW LEVEL SECURITY', part);
    EXECUTE format('CREATE POLICY tenant_isolation ON events.%I USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', part);
  END IF;
  RETURN part;
END $$;
REVOKE ALL ON FUNCTION events.ensure_month_partition(date) FROM PUBLIC;
