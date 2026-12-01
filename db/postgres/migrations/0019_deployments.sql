-- 0019 deployments: release management (services/control-plane/platform/src/deployments, Go ReleaseWorkflow).
-- Environments per project (ordered promotion path, protection rules, pluggable target driver with JSON config
-- validated against a JSON Schema kept in deploy.target_schemas), releases (versioned sets of work items + artifact
-- digests), deployments (one run of a release on one environment, with logs and the recorded rollback plan) and
-- rollback records. Production evidence itself lives in evidence.* (bound to the work items and the release).
-- Written to be re-runnable (IF NOT EXISTS).

CREATE SCHEMA IF NOT EXISTS deploy;
GRANT USAGE ON SCHEMA deploy TO aeip_app;

-- ---------------------------------------------------------------- deploy.target_schemas (global reference data)
-- One JSON Schema (draft 2020-12 subset: type, properties, required, additionalProperties, items, enum, minimum,
-- maximum, minLength, minItems, maxItems, pattern) per typed driver. Behaviour stays in code; the schema only
-- validates the environment's target configuration (no YAML, no behaviour in data).
CREATE TABLE IF NOT EXISTS deploy.target_schemas (
  driver text PRIMARY KEY CHECK (driver ~ '^[a-z][a-z0-9-]{1,40}$'),
  schema_version int NOT NULL CHECK (schema_version >= 1),
  json_schema jsonb NOT NULL,
  description text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now());
GRANT SELECT ON deploy.target_schemas TO aeip_app;

INSERT INTO deploy.target_schemas (driver, schema_version, description, json_schema) VALUES
('local-process', 1, 'Runs a configured command (argv, no shell) on the orchestrator worker, then health-checks a URL; smoke checks and a canary window follow.',
 '{
   "type": "object", "additionalProperties": false, "required": ["command", "healthUrl"],
   "properties": {
     "command": {"type": "array", "minItems": 1, "maxItems": 64, "items": {"type": "string", "minLength": 1}},
     "workdir": {"type": "string", "minLength": 1},
     "env": {"type": "object", "additionalProperties": {"type": "string"}},
     "timeoutSec": {"type": "integer", "minimum": 1, "maximum": 7200},
     "healthUrl": {"type": "string", "pattern": "^https?://"},
     "expectStatus": {"type": "integer", "minimum": 100, "maximum": 599},
     "healthTimeoutSec": {"type": "integer", "minimum": 1, "maximum": 3600},
     "healthIntervalSec": {"type": "integer", "minimum": 1, "maximum": 600},
     "smoke": {"type": "array", "maxItems": 50, "items": {"type": "object", "additionalProperties": false, "required": ["name", "url"],
       "properties": {"name": {"type": "string", "minLength": 1}, "url": {"type": "string", "pattern": "^https?://"}, "expectStatus": {"type": "integer", "minimum": 100, "maximum": 599}, "contains": {"type": "string"}}}},
     "canary": {"type": "object", "additionalProperties": false,
       "properties": {"windowSec": {"type": "integer", "minimum": 0, "maximum": 86400}, "intervalSec": {"type": "integer", "minimum": 1, "maximum": 3600},
                      "minSuccessRatio": {"type": "number", "minimum": 0, "maximum": 1}, "maxP95Ms": {"type": "integer", "minimum": 1, "maximum": 600000}}},
     "rollbackCommand": {"type": "array", "minItems": 1, "maxItems": 64, "items": {"type": "string", "minLength": 1}},
     "undeployCommand": {"type": "array", "minItems": 1, "maxItems": 64, "items": {"type": "string", "minLength": 1}}
   }
 }'::jsonb),
('noop', 1, 'Recorded no-op driver for tests and dry runs: simulates deploy/verify/rollback outcomes, never touches the network.',
 '{
   "type": "object", "additionalProperties": false,
   "properties": {
     "outcome": {"type": "string", "enum": ["succeed", "fail_deploy", "fail_health", "fail_smoke", "fail_canary", "fail_rollback"]},
     "logLines": {"type": "integer", "minimum": 0, "maximum": 1000},
     "smoke": {"type": "array", "maxItems": 50, "items": {"type": "object", "additionalProperties": false, "required": ["name"],
       "properties": {"name": {"type": "string", "minLength": 1}, "url": {"type": "string"}, "expectStatus": {"type": "integer", "minimum": 100, "maximum": 599}, "contains": {"type": "string"}}}},
     "canary": {"type": "object", "additionalProperties": false,
       "properties": {"windowSec": {"type": "integer", "minimum": 0, "maximum": 86400}, "intervalSec": {"type": "integer", "minimum": 1, "maximum": 3600},
                      "minSuccessRatio": {"type": "number", "minimum": 0, "maximum": 1}, "maxP95Ms": {"type": "integer", "minimum": 1, "maximum": 600000}}}
   }
 }'::jsonb)
ON CONFLICT (driver) DO NOTHING;

-- ---------------------------------------------------------------- deploy.environments
CREATE TABLE IF NOT EXISTS deploy.environments (
  environment_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  name text NOT NULL CHECK (name ~ '^[a-z][a-z0-9-]{0,39}$'),
  kind text NOT NULL CHECK (kind IN ('development','staging','production','custom')),
  position int NOT NULL CHECK (position >= 0),           -- promotion order (0 = first stage)
  description text NOT NULL DEFAULT '',
  protection jsonb NOT NULL DEFAULT '{}'::jsonb,          -- {requiredApprovers, maxTier, freezeWindows[]}
  driver text NOT NULL REFERENCES deploy.target_schemas (driver),
  target_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  current_release_id text,
  current_deployment_id text,
  health_status text NOT NULL DEFAULT 'unknown' CHECK (health_status IN ('unknown','healthy','degraded','down')),
  health_detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  health_checked_at timestamptz,
  revision int NOT NULL DEFAULT 1,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz);
CREATE UNIQUE INDEX IF NOT EXISTS environments_name_uq ON deploy.environments (tenant_id, project_id, name) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS environments_project_idx ON deploy.environments (tenant_id, project_id, position);

-- ---------------------------------------------------------------- deploy.releases
CREATE TABLE IF NOT EXISTS deploy.releases (
  release_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  version text NOT NULL CHECK (version ~ '^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$'),
  title text NOT NULL,
  notes text NOT NULL DEFAULT '',
  status text NOT NULL CHECK (status IN ('draft','pending_approval','approved','rejected','deploying','verifying','released','failed','rolled_back','cancelled')),
  artifacts jsonb NOT NULL DEFAULT '[]'::jsonb,           -- [{name, digest: "sha256:<64 hex>"}]
  max_tier text NOT NULL CHECK (max_tier IN ('T0','T1','T2','T3','T4')),
  target_environment_id text,                            -- environment of the current / last run
  current_deployment_id text,
  status_reason text,
  revision int NOT NULL DEFAULT 1,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz);
CREATE UNIQUE INDEX IF NOT EXISTS releases_version_uq ON deploy.releases (tenant_id, project_id, version);
CREATE INDEX IF NOT EXISTS releases_project_idx ON deploy.releases (tenant_id, project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS deploy.release_items (
  tenant_id text NOT NULL,
  release_id text NOT NULL REFERENCES deploy.releases ON DELETE CASCADE,
  work_item_id text NOT NULL,
  title text NOT NULL,
  risk_tier text NOT NULL CHECK (risk_tier IN ('T0','T1','T2','T3','T4')),
  state text NOT NULL DEFAULT 'included' CHECK (state IN ('included','releasing','released','rolled_back')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (release_id, work_item_id));
CREATE INDEX IF NOT EXISTS release_items_wi_idx ON deploy.release_items (tenant_id, work_item_id);

-- ---------------------------------------------------------------- deploy.deployments (+ logs)
CREATE TABLE IF NOT EXISTS deploy.deployments (
  deployment_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  release_id text NOT NULL REFERENCES deploy.releases,
  environment_id text NOT NULL REFERENCES deploy.environments,
  kind text NOT NULL CHECK (kind IN ('deploy','rollback')),
  status text NOT NULL CHECK (status IN ('pending','awaiting_approval','running','verifying','succeeded','failed','rolled_back','cancelled')),
  driver text NOT NULL,
  version text NOT NULL,
  previous_release_id text,
  rollback_plan jsonb NOT NULL DEFAULT '{}'::jsonb,       -- {strategy, toReleaseId, toVersion, artifacts, steps, previousDeploymentId}
  approval_id text,
  inbox_item_id text,
  required_approvals int NOT NULL DEFAULT 0 CHECK (required_approvals BETWEEN 0 AND 2),
  workflow_id text,
  run_id text,
  requested_by text NOT NULL,
  error text,
  verification jsonb NOT NULL DEFAULT '{}'::jsonb,         -- {smoke|canary|telemetry: {passed, evidenceId}}
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS deployments_release_idx ON deploy.deployments (tenant_id, release_id, created_at DESC);
CREATE INDEX IF NOT EXISTS deployments_env_idx ON deploy.deployments (tenant_id, environment_id, created_at DESC);
-- at most one active (not finished) deploy run per environment
CREATE UNIQUE INDEX IF NOT EXISTS deployments_active_env_uq ON deploy.deployments (environment_id)
  WHERE kind = 'deploy' AND status IN ('pending','awaiting_approval','running','verifying');

CREATE TABLE IF NOT EXISTS deploy.deployment_logs (
  tenant_id text NOT NULL,
  deployment_id text NOT NULL REFERENCES deploy.deployments ON DELETE CASCADE,
  seq bigint NOT NULL CHECK (seq >= 0),
  at timestamptz NOT NULL,
  stream text NOT NULL CHECK (stream IN ('stdout','stderr','system')),
  line text NOT NULL,
  PRIMARY KEY (deployment_id, seq));

-- ---------------------------------------------------------------- deploy.rollbacks
CREATE TABLE IF NOT EXISTS deploy.rollbacks (
  rollback_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  release_id text NOT NULL REFERENCES deploy.releases,
  environment_id text NOT NULL REFERENCES deploy.environments,
  deployment_id text NOT NULL REFERENCES deploy.deployments,           -- the run being rolled back
  rollback_deployment_id text REFERENCES deploy.deployments,          -- the run executing the plan
  to_release_id text,
  trigger text NOT NULL CHECK (trigger IN ('automatic','manual')),
  reason text NOT NULL,
  plan jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('running','succeeded','failed')),
  error text,
  requested_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz);
CREATE UNIQUE INDEX IF NOT EXISTS rollbacks_deployment_uq ON deploy.rollbacks (deployment_id);
CREATE INDEX IF NOT EXISTS rollbacks_release_idx ON deploy.rollbacks (tenant_id, release_id, created_at DESC);

-- ---------------------------------------------------------------- RLS (tenant isolation, forced for the owner too)
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['environments','releases','release_items','deployments','deployment_logs','rollbacks'] LOOP
    EXECUTE format('ALTER TABLE deploy.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE deploy.%I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'deploy' AND tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON deploy.%I USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', t);
    END IF;
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON deploy.environments, deploy.releases, deploy.release_items, deploy.deployments, deploy.rollbacks TO aeip_app;
GRANT DELETE ON deploy.release_items TO aeip_app;   -- editing the item set of a draft release
-- logs are append-only for the application role
GRANT SELECT, INSERT ON deploy.deployment_logs TO aeip_app;
