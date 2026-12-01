-- 0016 tools: Universal Tool Gateway (services/control-plane/tool-gateway) — idempotent invocations + fencing (Reconcile RPC),
-- overflow blobs for the 80 KB response budget (evidence://tool-output/…), single-use policy decision tokens,
-- health regression alerts. Extends the tools.* tables created in 0007. Written to be re-runnable (IF NOT EXISTS).

-- ---------------------------------------------------------------- tools.invocations: idempotency + fencing + envelope
ALTER TABLE tools.invocations ADD COLUMN IF NOT EXISTS project_id text;
ALTER TABLE tools.invocations ADD COLUMN IF NOT EXISTS agent_run_id text;
ALTER TABLE tools.invocations ADD COLUMN IF NOT EXISTS idempotency_key text;
ALTER TABLE tools.invocations ADD COLUMN IF NOT EXISTS fencing_token bigint NOT NULL DEFAULT 0;
ALTER TABLE tools.invocations ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'completed';
ALTER TABLE tools.invocations ADD COLUMN IF NOT EXISTS envelope jsonb;
ALTER TABLE tools.invocations ADD COLUMN IF NOT EXISTS completed_at timestamptz;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invocations_status_chk') THEN
    ALTER TABLE tools.invocations ADD CONSTRAINT invocations_status_chk CHECK (status IN ('pending','completed'));
  END IF;
END $$;
-- one invocation per (tenant, idempotency key): the claim row is the idempotency record
CREATE UNIQUE INDEX IF NOT EXISTS invocations_idem_uq ON tools.invocations (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- ---------------------------------------------------------------- tools.output_overflow (CA5 response budget)
CREATE TABLE IF NOT EXISTS tools.output_overflow (
  ref text PRIMARY KEY,                       -- evidence://tool-output/<tenant>/<invocation_id>
  tenant_id text NOT NULL,
  invocation_id text NOT NULL,
  items jsonb NOT NULL,
  total_items int NOT NULL CHECK (total_items >= 0),
  total_bytes int NOT NULL CHECK (total_bytes >= 0),
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS output_overflow_inv_idx ON tools.output_overflow (tenant_id, invocation_id);
ALTER TABLE tools.output_overflow ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'tools' AND tablename = 'output_overflow' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON tools.output_overflow USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
  END IF;
END $$;

-- ---------------------------------------------------------------- tools.policy_token_uses (single-use decision ids)
CREATE TABLE IF NOT EXISTS tools.policy_token_uses (
  decision_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  tool_id text NOT NULL,
  capability text NOT NULL,
  task_id text,
  used_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE tools.policy_token_uses ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'tools' AND tablename = 'policy_token_uses' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON tools.policy_token_uses USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
  END IF;
END $$;
-- a used token can never be "un-used"
REVOKE UPDATE, DELETE ON tools.policy_token_uses FROM aeip_app;

-- ---------------------------------------------------------------- tools.health_alerts (regression pass → fail)
CREATE TABLE IF NOT EXISTS tools.health_alerts (
  alert_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  backend text NOT NULL,
  previous_evidence_id text NOT NULL,
  current_evidence_id text NOT NULL,
  error_code text,
  detail text,
  at timestamptz NOT NULL,
  acknowledged_at timestamptz);
CREATE INDEX IF NOT EXISTS health_alerts_backend_idx ON tools.health_alerts (tenant_id, backend, at DESC);
ALTER TABLE tools.health_alerts ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'tools' AND tablename = 'health_alerts' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON tools.health_alerts USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON tools.output_overflow, tools.health_alerts TO aeip_app;
GRANT SELECT, INSERT ON tools.policy_token_uses TO aeip_app;
