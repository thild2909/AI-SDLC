-- 0026 outbox dead-letter queue + request idempotency keys.
--   events.outbox.next_attempt_at     exponential backoff: a failed row is not retried before this instant, and later rows
--                                     of the same tenant are held back meanwhile (per-tenant order is kept)
--   events.outbox_dead_letters        poison rows moved out of events.outbox after MSN_OUTBOX_MAX_ATTEMPTS failed publishes,
--                                     so the tenant's stream continues; an admin can list and requeue them (requeue appends
--                                     a fresh outbox row at the end of the tenant's stream and stamps the DLQ row)
--   work.request_idempotency          client idempotency keys for create APIs (workItems.create `idempotencyKey`): one row
--                                     per (tenant, operation, key) → the resource it created + the request hash (a reused
--                                     key with a different request is a conflict)
-- Same tenancy model as 0022/0025: tenant-scoped, RLS enabled AND forced.

ALTER TABLE events.outbox ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;
CREATE INDEX IF NOT EXISTS outbox_tenant_unpublished_idx ON events.outbox (tenant_id, outbox_id) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS events.outbox_dead_letters (
  dlq_id bigserial PRIMARY KEY,
  outbox_id bigint NOT NULL UNIQUE,
  tenant_id text NOT NULL,
  event_id text NOT NULL,
  topic text NOT NULL,
  payload jsonb NOT NULL,
  attempts int NOT NULL CHECK (attempts >= 0),
  last_error text,
  created_at timestamptz NOT NULL,
  dead_at timestamptz NOT NULL DEFAULT now(),
  requeued_at timestamptz,
  requeued_by text,
  requeued_outbox_id bigint,
  CHECK ((requeued_at IS NULL) = (requeued_by IS NULL)));
CREATE INDEX IF NOT EXISTS outbox_dead_letters_tenant_idx ON events.outbox_dead_letters (tenant_id, dlq_id) WHERE requeued_at IS NULL;

CREATE TABLE IF NOT EXISTS work.request_idempotency (
  tenant_id text NOT NULL,
  operation text NOT NULL CHECK (length(operation) BETWEEN 1 AND 100),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  resource_id text NOT NULL,
  request_hash text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, operation, idempotency_key));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['events.outbox_dead_letters', 'work.request_idempotency'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO aeip_app', t);
  END LOOP;
END $$;
GRANT USAGE, SELECT, UPDATE ON SEQUENCE events.outbox_dead_letters_dlq_id_seq TO aeip_app;
