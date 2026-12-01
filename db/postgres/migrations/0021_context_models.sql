-- 0021 context & models (docs/modules/context-models.md; docs/03 §11 S9 Context Engine, docs/04 §6 Model Gateway).
--   ctx.templates          tenant overrides of the versioned context templates (defaults live in data/context-templates/*.json)
--   ctx.manifests          one manifest per context build/preview: what was injected and what was dropped, and why
--                          (references + REDACTED previews only — raw context content is never stored here)
--   llm.usage              Model Gateway usage ledger: one row per LLM call (tokens, cost, latency, status, cache hit)
--   llm.routing_overrides  validated per-tenant routing overrides (tiers / fallbacks / disabled deployments / allow-lists /
--                          rate limits), versioned; exactly one active version per tenant
--   llm.routing_changes    platform change requests for routing (production changes wait for an Inbox approval)
-- No usage ledger existed in 0000–0016 (exec.agent_runs only keeps per-run totals, exec.budgets running sums).
-- Owned by: msn_ai.context (templates read, manifests write), msn_model_gateway (usage write, overrides read/write),
-- platform src/context-models (templates write, change requests, analytics reads).
CREATE SCHEMA IF NOT EXISTS ctx;
CREATE SCHEMA IF NOT EXISTS llm;
GRANT USAGE ON SCHEMA ctx TO aeip_app;
GRANT USAGE ON SCHEMA llm TO aeip_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA ctx GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aeip_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA llm GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aeip_app;

-- ---------------------------------------------------------------- ctx.templates
CREATE TABLE IF NOT EXISTS ctx.templates (
  tenant_id text NOT NULL,
  template_id text NOT NULL CHECK (template_id ~ '^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$'),   -- <agent_role>.<task_type>
  version int NOT NULL CHECK (version >= 1),
  agent_role text NOT NULL,
  task_type text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft','active','retired')),
  doc jsonb NOT NULL,                                -- full ContextTemplate (data/schema/context-template.schema.json)
  doc_hash text NOT NULL,
  base_version int,                                  -- version (tenant or default) this one was derived from
  change_note text NOT NULL DEFAULT '',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_by text,
  activated_at timestamptz,
  PRIMARY KEY (tenant_id, template_id, version),
  CHECK (template_id = agent_role || '.' || task_type),
  CHECK ((status = 'active') = (activated_at IS NOT NULL) OR status = 'retired'));
CREATE UNIQUE INDEX IF NOT EXISTS templates_one_active ON ctx.templates (tenant_id, template_id) WHERE status = 'active';
ALTER TABLE ctx.templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE ctx.templates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ctx.templates;
CREATE POLICY tenant_isolation ON ctx.templates USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
-- versions are immutable documents: only status/activation columns may change
REVOKE UPDATE, DELETE ON ctx.templates FROM aeip_app;
GRANT UPDATE (status, activated_by, activated_at) ON ctx.templates TO aeip_app;

-- ---------------------------------------------------------------- ctx.manifests
CREATE TABLE IF NOT EXISTS ctx.manifests (
  manifest_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text,
  task_id text NOT NULL,
  run_id text,                                       -- agent run / harness session when known
  kind text NOT NULL CHECK (kind IN ('build','preview')),
  package_ref text NOT NULL,
  digest text NOT NULL,
  agent_role text NOT NULL,
  task_type text NOT NULL,
  template_id text NOT NULL,
  template_version int NOT NULL,
  template_source text NOT NULL CHECK (template_source IN ('default','tenant','draft','none')),
  profile text NOT NULL,
  token_budget int NOT NULL CHECK (token_budget > 0),
  tokens_used int NOT NULL CHECK (tokens_used >= 0),
  reserve int NOT NULL CHECK (reserve >= 0),
  included_count int NOT NULL CHECK (included_count >= 0),
  dropped_count int NOT NULL CHECK (dropped_count >= 0),
  memory_abstained boolean,
  sources jsonb NOT NULL,                            -- per-source summary (budget, used, items, dropped)
  items jsonb NOT NULL,                              -- included items: source, ref, id, score, tokens, why, redacted preview
  dropped jsonb NOT NULL,                            -- dropped items: source, ref, reason, tokens
  ledger jsonb NOT NULL,                             -- fidelity ledger (truncate / summarize / drop / dedupe / neutralize)
  provider_errors jsonb NOT NULL DEFAULT '[]',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS manifests_task_idx ON ctx.manifests (tenant_id, task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS manifests_run_idx ON ctx.manifests (tenant_id, run_id) WHERE run_id IS NOT NULL;
ALTER TABLE ctx.manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE ctx.manifests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ctx.manifests;
CREATE POLICY tenant_isolation ON ctx.manifests USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
REVOKE UPDATE, DELETE ON ctx.manifests FROM aeip_app;     -- append-only audit trail

-- ---------------------------------------------------------------- llm.usage (usage ledger)
CREATE TABLE IF NOT EXISTS llm.usage (
  usage_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  request_id text NOT NULL,
  project_id text,
  task_id text,
  run_id text,
  agent_role text,
  endpoint text NOT NULL CHECK (endpoint IN ('chat','messages','embeddings')),
  requested_model text NOT NULL,
  tier text,
  logical_model text,
  provider text,
  deployment text,                                   -- provider/model ref that served (or last tried)
  tokens_in bigint NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),          -- uncached prompt tokens
  tokens_out bigint NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cache_read_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  cost_usd numeric(18,8) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  latency_ms int NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  status text NOT NULL CHECK (status IN ('ok','error','denied','rate_limited','budget_exceeded','unavailable')),
  error_class text,                                  -- client_error | transient | deterministic | stream_error | policy | rate_limit | budget | unavailable | auth
  cache_hit boolean NOT NULL DEFAULT false,
  failover boolean NOT NULL DEFAULT false,
  stream boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'ok') = (error_class IS NULL)));
CREATE INDEX IF NOT EXISTS usage_tenant_time_idx ON llm.usage (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS usage_task_idx ON llm.usage (tenant_id, task_id) WHERE task_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS usage_request_uq ON llm.usage (tenant_id, request_id);
ALTER TABLE llm.usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm.usage FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON llm.usage;
CREATE POLICY tenant_isolation ON llm.usage USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
REVOKE UPDATE, DELETE ON llm.usage FROM aeip_app;  -- ledger: append-only

-- ---------------------------------------------------------------- llm.routing_overrides
CREATE TABLE IF NOT EXISTS llm.routing_overrides (
  tenant_id text NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  status text NOT NULL CHECK (status IN ('active','superseded')),
  doc jsonb NOT NULL,                                -- RoutingOverride (msn_model_gateway.overrides), validated by the gateway
  doc_hash text NOT NULL,
  applied_by text NOT NULL,
  change_id text,                                    -- llm.routing_changes row that produced it
  approval_id text,                                  -- Inbox approval for production changes
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, version));
CREATE UNIQUE INDEX IF NOT EXISTS routing_overrides_one_active ON llm.routing_overrides (tenant_id) WHERE status = 'active';
ALTER TABLE llm.routing_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm.routing_overrides FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON llm.routing_overrides;
CREATE POLICY tenant_isolation ON llm.routing_overrides USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
REVOKE UPDATE, DELETE ON llm.routing_overrides FROM aeip_app;
GRANT UPDATE (status) ON llm.routing_overrides TO aeip_app;

-- ---------------------------------------------------------------- llm.routing_changes (platform change requests)
CREATE TABLE IF NOT EXISTS llm.routing_changes (
  change_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('production','staging')),
  status text NOT NULL CHECK (status IN ('pending_approval','approved','rejected','applied','failed','cancelled')),
  doc jsonb NOT NULL,
  doc_hash text NOT NULL,
  base_version int NOT NULL DEFAULT 0,               -- active override version the change was made against (0 = none)
  summary text NOT NULL,
  requested_by text NOT NULL,
  approval_id text,
  package_hash text,
  applied_version int,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (environment = 'staging' OR status IN ('cancelled','failed') OR approval_id IS NOT NULL));
CREATE INDEX IF NOT EXISTS routing_changes_tenant_idx ON llm.routing_changes (tenant_id, created_at DESC);
ALTER TABLE llm.routing_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm.routing_changes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON llm.routing_changes;
CREATE POLICY tenant_isolation ON llm.routing_changes USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

GRANT SELECT, INSERT ON ctx.templates, ctx.manifests, llm.usage, llm.routing_overrides TO aeip_app;
GRANT SELECT, INSERT, UPDATE ON llm.routing_changes TO aeip_app;
