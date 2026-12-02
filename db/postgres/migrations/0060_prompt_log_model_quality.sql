-- 0060 opt-in prompt/completion log + model quality scores (Model Gateway: promptlog.py, modelstats.py).
--   llm.prompt_log_settings  per-tenant opt-in (off unless a row says enabled; the gateway refuses enabling for ZDR tenants)
--   llm.prompt_logs          one row per sampled LLM call: redacted + truncated request/completion SEALED in `payload`
--                            (AES-256-GCM envelope, AAD = tenant + log id; never plaintext), linked to llm.usage by
--                            (tenant_id, request_id) and to the trace by trace_id; expires_at drives the retention purge
--   llm.model_quality        benchmark quality scores per model (0-1) ingested from evaluation reports; tenant_id
--                            '_global' holds platform-wide scores (benchmark runs, never tenant traffic)
-- Owned by: msn_model_gateway (all writes), platform/console via the gateway admin API (reads).
CREATE SCHEMA IF NOT EXISTS llm;

-- ---------------------------------------------------------------- llm.prompt_log_settings
CREATE TABLE IF NOT EXISTS llm.prompt_log_settings (
  tenant_id text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  sample_rate numeric(5,4) NOT NULL DEFAULT 1 CHECK (sample_rate >= 0 AND sample_rate <= 1),
  max_chars int NOT NULL DEFAULT 32000 CHECK (max_chars BETWEEN 256 AND 2000000),
  retention_days int NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 365),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE llm.prompt_log_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm.prompt_log_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON llm.prompt_log_settings;
CREATE POLICY tenant_isolation ON llm.prompt_log_settings USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT, UPDATE ON llm.prompt_log_settings TO aeip_app;

-- ---------------------------------------------------------------- llm.prompt_logs
CREATE TABLE IF NOT EXISTS llm.prompt_logs (
  log_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  request_id text NOT NULL,                          -- = llm.usage.request_id of the same call
  endpoint text NOT NULL CHECK (endpoint IN ('chat','messages')),
  requested_model text NOT NULL,
  deployment text,
  status text NOT NULL CHECK (status IN ('ok','error','denied','rate_limited','budget_exceeded','unavailable')),
  trace_id text CHECK (trace_id IS NULL OR trace_id ~ '^[0-9a-f]{32}$'),
  span_id text CHECK (span_id IS NULL OR span_id ~ '^[0-9a-f]{16}$'),
  project_id text,
  task_id text,
  run_id text,
  agent_role text,
  prompt_chars int NOT NULL DEFAULT 0 CHECK (prompt_chars >= 0),         -- before truncation, after redaction
  completion_chars int NOT NULL DEFAULT 0 CHECK (completion_chars >= 0),
  truncated boolean NOT NULL DEFAULT false,
  redactions int NOT NULL DEFAULT 0 CHECK (redactions >= 0),
  stream boolean NOT NULL DEFAULT false,
  payload jsonb NOT NULL CHECK (payload ? 'ct' AND payload ? 'wrappedDek'),   -- sealed envelope only
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > created_at));
CREATE UNIQUE INDEX IF NOT EXISTS prompt_logs_request_uq ON llm.prompt_logs (tenant_id, request_id);
CREATE INDEX IF NOT EXISTS prompt_logs_tenant_time_idx ON llm.prompt_logs (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS prompt_logs_task_idx ON llm.prompt_logs (tenant_id, task_id, created_at DESC) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS prompt_logs_run_idx ON llm.prompt_logs (tenant_id, run_id, created_at DESC) WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS prompt_logs_trace_idx ON llm.prompt_logs (tenant_id, trace_id) WHERE trace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS prompt_logs_expiry_idx ON llm.prompt_logs (expires_at);
ALTER TABLE llm.prompt_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm.prompt_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON llm.prompt_logs;
CREATE POLICY tenant_isolation ON llm.prompt_logs USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
-- Retention purge: runs WITHOUT a tenant context and with `app.prompt_log_purge = 'on'` (set like app.tenant_id, by
-- the gateway's purge transaction only). It can see and delete only rows whose retention has passed, in any tenant.
-- (DELETE … WHERE needs the rows to pass a SELECT policy too, hence the pair.)
DROP POLICY IF EXISTS purge_expired_select ON llm.prompt_logs;
CREATE POLICY purge_expired_select ON llm.prompt_logs FOR SELECT TO aeip_app
  USING (aeip_tenant() IS NULL AND current_setting('app.prompt_log_purge', true) = 'on' AND expires_at <= now());
DROP POLICY IF EXISTS purge_expired ON llm.prompt_logs;
CREATE POLICY purge_expired ON llm.prompt_logs FOR DELETE TO aeip_app
  USING (aeip_tenant() IS NULL AND current_setting('app.prompt_log_purge', true) = 'on' AND expires_at <= now());
REVOKE UPDATE ON llm.prompt_logs FROM aeip_app;   -- entries are immutable; only inserted and purged
GRANT SELECT, INSERT, DELETE ON llm.prompt_logs TO aeip_app;

-- ---------------------------------------------------------------- llm.model_quality
CREATE TABLE IF NOT EXISTS llm.model_quality (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL,                           -- '_global' = platform-wide benchmark scores
  model text NOT NULL,                               -- deployment ref (provider/model) or logical model id
  suite text NOT NULL,
  score numeric(6,5) NOT NULL CHECK (score >= 0 AND score <= 1),
  samples int CHECK (samples IS NULL OR samples >= 0),
  pass_rate numeric(6,5) CHECK (pass_rate IS NULL OR (pass_rate >= 0 AND pass_rate <= 1)),
  metrics jsonb NOT NULL DEFAULT '{}',
  source text NOT NULL,
  run_id text,
  measured_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS model_quality_latest_idx ON llm.model_quality (tenant_id, model, suite, measured_at DESC);
ALTER TABLE llm.model_quality ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm.model_quality FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON llm.model_quality;
CREATE POLICY tenant_isolation ON llm.model_quality USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
REVOKE UPDATE, DELETE ON llm.model_quality FROM aeip_app;   -- append-only history; the latest row per (model, suite) wins
GRANT SELECT, INSERT ON llm.model_quality TO aeip_app;
