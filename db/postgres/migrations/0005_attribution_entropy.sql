-- 0005 failure attribution + entropy reports (docs/08 §5, docs/06 §6–7).
-- Owned by @aeip/failure-attribution and @aeip/entropy-auditor. exec.interventions is owned elsewhere.
-- Additions vs docs/08 §5 (see package READMEs): failure_attributions.signature / workspace_fingerprint /
-- root_cause_key (repair-loop control); entropy_reports.project_id / tier / within_thresholds / measurements.

CREATE TABLE exec.failure_attributions (     -- `06` §6
  attribution_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text NOT NULL, attempt int NOT NULL CHECK (attempt >= 0),
  class text NOT NULL CHECK (class IN ('SPEC','CODE_COMPILE','CODE_LOGIC','TEST_DEFECT','ENV','DATA',
       'DEPENDENCY_API','TOOL','POLICY','MODEL','BUDGET','UNKNOWN')),
  confidence numeric NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  decided_by text NOT NULL, root_cause text, root_cause_key text, signature text, workspace_fingerprint text,
  signals text[], evidence_ids text[] NOT NULL DEFAULT '{}', similar_memory_ids text[], recovery_plan jsonb,
  outcome text CHECK (outcome IN ('recovered','escalated','failed')), created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX failure_attributions_task_idx ON exec.failure_attributions (tenant_id, task_id, attempt);
ALTER TABLE exec.failure_attributions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON exec.failure_attributions USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE exec.entropy_reports (          -- `06` §7
  entropy_report_id text PRIMARY KEY, tenant_id text NOT NULL, project_id text, task_id text NOT NULL,
  commit_sha text NOT NULL, baseline_commit text NOT NULL, tier text CHECK (tier IS NULL OR tier IN ('T0','T1','T2','T3','T4')),
  score numeric NOT NULL, within_thresholds boolean NOT NULL,
  blocking jsonb NOT NULL, warnings jsonb NOT NULL, measurements jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX entropy_reports_project_idx ON exec.entropy_reports (tenant_id, project_id, created_at);
CREATE INDEX entropy_reports_task_idx ON exec.entropy_reports (tenant_id, task_id);
ALTER TABLE exec.entropy_reports ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON exec.entropy_reports USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
