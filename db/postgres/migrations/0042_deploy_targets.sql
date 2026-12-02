-- 0042 deployment targets + cloud cost guardrails (services/control-plane/platform/src/deployments, Go internal/deploy).
--  * target schemas of the tool-backed drivers `docker`, `kubernetes`, `aws-ecs` (the Go drivers re-validate strictly).
--    Credentials are NEVER part of a target config: `*SecretRef` fields name a worker-side secret
--    (MSN_DEPLOY_SECRET_<REF> on the orchestrator worker) that resolves to a kubeconfig path / AWS profile / env file.
--  * environments.cost: optional cost guardrail config {estimatedMonthlyCost, currency, maxReplicas, instanceSize}.
--  * deployments.cost: the cost guardrail evaluated for the run (snapshot = baseline of the next delta, reasons).
--  * deploy.cost_policies: per-project auto-approve threshold of the estimated monthly cost delta.
-- Re-runnable (IF NOT EXISTS / ON CONFLICT).

INSERT INTO deploy.target_schemas (driver, schema_version, description, json_schema) VALUES
('docker', 1, 'Runs the release image (repository@sha256 digest from the release artifacts) as one container via the docker CLI; the previous container is kept for rollback. Health: healthUrl, else the container state/HEALTHCHECK.',
 '{
   "type": "object", "additionalProperties": false, "required": ["image", "containerName"],
   "properties": {
     "image": {"type": "string", "maxLength": 255, "pattern": "^[a-z0-9][a-z0-9._-]*(:[0-9]{1,5})?(/[a-z0-9][a-z0-9._-]*)*$", "description": "repository without tag or digest"},
     "artifact": {"type": "string", "minLength": 1, "maxLength": 200, "description": "release artifact carrying the image digest (default: the only one / the one named like the image)"},
     "containerName": {"type": "string", "pattern": "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$"},
     "context": {"type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,252}$", "description": "docker context (remote host)"},
     "ports": {"type": "array", "maxItems": 50, "items": {"type": "string", "pattern": "^(([0-9]{1,3}[.]){3}[0-9]{1,3}:)?[0-9]{1,5}:[0-9]{1,5}(/(tcp|udp))?$"}},
     "env": {"type": "object", "additionalProperties": {"type": "string", "maxLength": 4096}},
     "envFileSecretRef": {"type": "string", "pattern": "^[A-Za-z][A-Za-z0-9_]{0,63}$", "description": "worker secret naming an env file (secrets never inline)"},
     "network": {"type": "string", "pattern": "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$"},
     "args": {"type": "array", "maxItems": 64, "items": {"type": "string", "maxLength": 4096}},
     "timeoutSec": {"type": "integer", "minimum": 1, "maximum": 7200},
     "dryRun": {"type": "boolean"},
     "healthUrl": {"type": "string", "pattern": "^https?://"},
     "expectStatus": {"type": "integer", "minimum": 100, "maximum": 599},
     "healthTimeoutSec": {"type": "integer", "minimum": 1, "maximum": 3600},
     "healthIntervalSec": {"type": "integer", "minimum": 1, "maximum": 600},
     "smoke": {"type": "array", "maxItems": 50, "items": {"type": "object", "additionalProperties": false, "required": ["name"],
       "properties": {"name": {"type": "string", "minLength": 1}, "url": {"type": "string", "pattern": "^https?://"}, "expectStatus": {"type": "integer", "minimum": 100, "maximum": 599}, "contains": {"type": "string"}}}},
     "canary": {"type": "object", "additionalProperties": false,
       "properties": {"windowSec": {"type": "integer", "minimum": 0, "maximum": 86400}, "intervalSec": {"type": "integer", "minimum": 1, "maximum": 3600},
                      "minSuccessRatio": {"type": "number", "minimum": 0, "maximum": 1}, "maxP95Ms": {"type": "integer", "minimum": 1, "maximum": 600000}}}
   }
 }'::jsonb),
('kubernetes', 1, 'Sets the image (repository@sha256 digest) of a Deployment container with kubectl, waits for the rollout; rollback = rollout undo (or the previous digest). Kubeconfig from a worker secret reference. Health: healthUrl, else the rollout state.',
 '{
   "type": "object", "additionalProperties": false, "required": ["namespace", "deployment", "container", "image", "kubeconfigSecretRef"],
   "properties": {
     "namespace": {"type": "string", "pattern": "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$"},
     "deployment": {"type": "string", "pattern": "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$"},
     "container": {"type": "string", "pattern": "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$"},
     "image": {"type": "string", "maxLength": 255, "pattern": "^[a-z0-9][a-z0-9._-]*(:[0-9]{1,5})?(/[a-z0-9][a-z0-9._-]*)*$"},
     "artifact": {"type": "string", "minLength": 1, "maxLength": 200},
     "kubeconfigSecretRef": {"type": "string", "pattern": "^[A-Za-z][A-Za-z0-9_]{0,63}$", "description": "worker secret naming the kubeconfig file (never inline)"},
     "context": {"type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,252}$"},
     "manifests": {"type": "array", "maxItems": 32, "items": {"type": "string", "minLength": 1, "pattern": "^[^-]"}},
     "replicas": {"type": "integer", "minimum": 0, "maximum": 1000},
     "rolloutTimeoutSec": {"type": "integer", "minimum": 1, "maximum": 7200},
     "rollbackStrategy": {"type": "string", "enum": ["undo", "previous-image"]},
     "dryRun": {"type": "boolean"},
     "healthUrl": {"type": "string", "pattern": "^https?://"},
     "expectStatus": {"type": "integer", "minimum": 100, "maximum": 599},
     "healthTimeoutSec": {"type": "integer", "minimum": 1, "maximum": 3600},
     "healthIntervalSec": {"type": "integer", "minimum": 1, "maximum": 600},
     "smoke": {"type": "array", "maxItems": 50, "items": {"type": "object", "additionalProperties": false, "required": ["name"],
       "properties": {"name": {"type": "string", "minLength": 1}, "url": {"type": "string", "pattern": "^https?://"}, "expectStatus": {"type": "integer", "minimum": 100, "maximum": 599}, "contains": {"type": "string"}}}},
     "canary": {"type": "object", "additionalProperties": false,
       "properties": {"windowSec": {"type": "integer", "minimum": 0, "maximum": 86400}, "intervalSec": {"type": "integer", "minimum": 1, "maximum": 3600},
                      "minSuccessRatio": {"type": "number", "minimum": 0, "maximum": 1}, "maxP95Ms": {"type": "integer", "minimum": 1, "maximum": 600000}}}
   }
 }'::jsonb),
('aws-ecs', 1, 'Registers a task definition revision with the image (repository@sha256 digest) for an ECS service via the AWS CLI v2, waits for services-stable; rollback = previous revision (or the previous digest). AWS profile/role from a worker secret reference. Health: healthUrl, else the service state.',
 '{
   "type": "object", "additionalProperties": false, "required": ["region", "cluster", "service", "container", "image", "profileSecretRef"],
   "properties": {
     "region": {"type": "string", "pattern": "^[a-z]{2}(-gov)?-[a-z]+-[0-9]$"},
     "cluster": {"type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$"},
     "service": {"type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$"},
     "container": {"type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$"},
     "image": {"type": "string", "maxLength": 255, "pattern": "^[a-z0-9][a-z0-9._-]*(:[0-9]{1,5})?(/[a-z0-9][a-z0-9._-]*)*$"},
     "artifact": {"type": "string", "minLength": 1, "maxLength": 200},
     "profileSecretRef": {"type": "string", "pattern": "^[A-Za-z][A-Za-z0-9_]{0,63}$", "description": "worker secret naming the AWS CLI profile (which may assume a role); never access keys"},
     "desiredCount": {"type": "integer", "minimum": 0, "maximum": 1000},
     "waitTimeoutSec": {"type": "integer", "minimum": 1, "maximum": 7200},
     "rollbackStrategy": {"type": "string", "enum": ["previous-revision", "previous-image"]},
     "dryRun": {"type": "boolean"},
     "healthUrl": {"type": "string", "pattern": "^https?://"},
     "expectStatus": {"type": "integer", "minimum": 100, "maximum": 599},
     "healthTimeoutSec": {"type": "integer", "minimum": 1, "maximum": 3600},
     "healthIntervalSec": {"type": "integer", "minimum": 1, "maximum": 600},
     "smoke": {"type": "array", "maxItems": 50, "items": {"type": "object", "additionalProperties": false, "required": ["name"],
       "properties": {"name": {"type": "string", "minLength": 1}, "url": {"type": "string", "pattern": "^https?://"}, "expectStatus": {"type": "integer", "minimum": 100, "maximum": 599}, "contains": {"type": "string"}}}},
     "canary": {"type": "object", "additionalProperties": false,
       "properties": {"windowSec": {"type": "integer", "minimum": 0, "maximum": 86400}, "intervalSec": {"type": "integer", "minimum": 1, "maximum": 3600},
                      "minSuccessRatio": {"type": "number", "minimum": 0, "maximum": 1}, "maxP95Ms": {"type": "integer", "minimum": 1, "maximum": 600000}}}
   }
 }'::jsonb)
ON CONFLICT (driver) DO UPDATE SET schema_version = EXCLUDED.schema_version, json_schema = EXCLUDED.json_schema, description = EXCLUDED.description, updated_at = now();

-- ---------------------------------------------------------------- cost guardrails
ALTER TABLE deploy.environments ADD COLUMN IF NOT EXISTS cost jsonb NOT NULL DEFAULT '{}'::jsonb;   -- {estimatedMonthlyCost, currency, maxReplicas, instanceSize}
ALTER TABLE deploy.deployments ADD COLUMN IF NOT EXISTS cost jsonb NOT NULL DEFAULT '{}'::jsonb;    -- evaluated guardrail {requiresApproval, reasons, snapshot, previous, delta, …}

CREATE TABLE IF NOT EXISTS deploy.cost_policies (
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  auto_approve_monthly_delta numeric(14,2) NOT NULL DEFAULT 0 CHECK (auto_approve_monthly_delta >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  revision int NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, project_id));
ALTER TABLE deploy.cost_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.cost_policies FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'deploy' AND tablename = 'cost_policies' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON deploy.cost_policies USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE ON deploy.cost_policies TO aeip_app;
