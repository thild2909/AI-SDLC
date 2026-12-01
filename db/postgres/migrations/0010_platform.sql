-- 0010 platform (TS NestJS service, services/control-plane/platform): tables the v3 platform needs beyond 0000–0009.
--   work.plan_approvals     human approval of a sealed plan, bound to its profile_hash (POST /v1/plans/{id}:approve)
--   work.orchestrations     work item → Temporal workflow ref returned by OrchestratorService.SubmitWorkItem
--   policy.bundle_settings  per-tenant PARAMETERS of the typed built-in policies (no behaviour: policies are code)
-- All tenant-scoped with the standard RLS policy (tenant_id = aeip_tenant()).

CREATE TABLE IF NOT EXISTS work.plan_approvals (
  approval_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  workflow_id text NOT NULL REFERENCES work.workflows,
  profile_hash text NOT NULL,
  approved_by text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workflow_id));
ALTER TABLE work.plan_approvals ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.plan_approvals USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE IF NOT EXISTS work.orchestrations (
  tenant_id text NOT NULL,
  work_item_id text NOT NULL REFERENCES work.work_items,
  workflow_id text,
  run_id text,
  status text NOT NULL CHECK (status IN ('submitted', 'pending_submit')),
  last_error text,
  submitted_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (work_item_id),
  CHECK (status <> 'submitted' OR workflow_id IS NOT NULL));
CREATE INDEX IF NOT EXISTS orchestrations_pending_idx ON work.orchestrations (tenant_id, status) WHERE status = 'pending_submit';
ALTER TABLE work.orchestrations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.orchestrations USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE IF NOT EXISTS policy.bundle_settings (
  tenant_id text NOT NULL,
  bundle text NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  settings jsonb NOT NULL,
  settings_hash text NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bundle));
ALTER TABLE policy.bundle_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy.bundle_settings USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- lookups the platform read models need
CREATE INDEX IF NOT EXISTS approvals_task_idx ON evidence.approvals (tenant_id, task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS approvals_work_item_idx ON evidence.approvals (tenant_id, work_item_id) WHERE work_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS gate_results_work_item_idx ON evidence.gate_results (tenant_id, work_item_id) WHERE work_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS event_log_execution_idx ON events.event_log (tenant_id, execution_id, seq) WHERE execution_id IS NOT NULL;
