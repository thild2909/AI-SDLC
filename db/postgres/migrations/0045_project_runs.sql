-- 0045 "Human as Requester": project runs (Master Orchestrator) + autonomy by decision class
--   (docs/modules/project-orchestrator.md, docs/modules/autonomy.md).
--   * core.projects.autonomy_mode: `supervised` (default — every approval the tier requires goes to a human, today's
--     behaviour) | `requester` (the human is asked only for business-critical decisions; routine / reversible technical
--     approvals are decided by the platform autonomy policy, platform src/project-runs/autonomy.ts, and logged).
--   * work.project_runs: one run of the ProjectLifecycle workflow (orchestrator) per natural-language project request:
--     the epic it created, mode, budget / stop conditions, phase timeline, PRD confirmation, delivery package.
--     At most one active run per project.
--   * work.autonomy_decisions: append-only decision log of the autonomy policy ({action, class, rule, evidence,
--     reversible, outcome}) — every approval decided by policy AND every item deliberately left to the requester.
ALTER TABLE core.projects ADD COLUMN IF NOT EXISTS autonomy_mode text NOT NULL DEFAULT 'supervised';
ALTER TABLE core.projects ADD CONSTRAINT projects_autonomy_mode_check CHECK (autonomy_mode IN ('supervised','requester'));
ALTER TABLE core.projects ADD COLUMN IF NOT EXISTS autonomy_mode_by text;
ALTER TABLE core.projects ADD COLUMN IF NOT EXISTS autonomy_mode_at timestamptz;

CREATE TABLE work.project_runs (
  run_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL REFERENCES core.projects,
  epic_work_item_id text REFERENCES work.work_items (work_item_id),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  request text NOT NULL CHECK (length(request) BETWEEN 1 AND 20000),
  mode text NOT NULL CHECK (mode IN ('supervised','requester')),
  status text NOT NULL CHECK (status IN ('starting','running','waiting_user','done','failed','cancelled','stopped')),
  phase text NOT NULL,
  workflow_id text,
  workflow_run_id text,
  -- stop conditions: {maxUsd, maxTokens, deadlineAt, maxRounds, maxReworkPerStory, wipLimit, includeShould}
  budget jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- phase timeline [{phase, at, note}], estimates, PRD summary, acceptance result, release refs …
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  delivery jsonb,
  prd_confirmed_at timestamptz,
  prd_confirmed_by text,
  status_reason text,
  requested_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz);
CREATE INDEX project_runs_project_idx ON work.project_runs (tenant_id, project_id, created_at DESC);
CREATE INDEX project_runs_epic_idx ON work.project_runs (tenant_id, epic_work_item_id) WHERE epic_work_item_id IS NOT NULL;
CREATE UNIQUE INDEX project_runs_one_active ON work.project_runs (tenant_id, project_id) WHERE status IN ('starting','running','waiting_user');
ALTER TABLE work.project_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.project_runs USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE work.autonomy_decisions (
  decision_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text,
  run_id text,
  work_item_id text,
  inbox_item_id text,
  action text NOT NULL,
  decision_class text NOT NULL CHECK (decision_class IN ('routine_technical','reversible_technical','business_critical')),
  subtype text CHECK (subtype IS NULL OR subtype IN ('requirements','financial','production_release','irreversible_data','security_risk','external_commitment')),
  rule text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('auto_approved','auto_answered','auto_resolved','asked_user')),
  mode text NOT NULL CHECK (mode IN ('supervised','requester')),
  reversible boolean NOT NULL,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text NOT NULL DEFAULT '',
  decided_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX autonomy_decisions_project_idx ON work.autonomy_decisions (tenant_id, project_id, created_at DESC);
CREATE INDEX autonomy_decisions_run_idx ON work.autonomy_decisions (tenant_id, run_id, created_at) WHERE run_id IS NOT NULL;
CREATE INDEX autonomy_decisions_wi_idx ON work.autonomy_decisions (tenant_id, work_item_id) WHERE work_item_id IS NOT NULL;
ALTER TABLE work.autonomy_decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.autonomy_decisions USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
-- append-only: the application role may insert and read, never rewrite the log
REVOKE UPDATE, DELETE ON work.autonomy_decisions FROM aeip_app;
