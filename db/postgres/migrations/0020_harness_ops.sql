-- 0020 harness operations (console module "Harness"): operator resume requests (owned by services/execution-plane/
-- harness-runner, Go) and budget-raise requests awaiting a human approval (owned by services/control-plane/platform,
-- src/harness-ops). Idempotent (IF NOT EXISTS / guarded policies) so Go and TS integration tests can apply it before
-- tools/migrate.py runs. Both tables are tenant-isolated with RLS on app.tenant_id (aeip_tenant()).

-- Operator "resume from checkpoint": a request only. It is honoured through the normal pause/resume path (the next
-- HarnessService.Resume by the lease holder, or immediately when a strictly higher fencing token is supplied) and is
-- never executed without an attested sandbox.
CREATE TABLE IF NOT EXISTS exec.harness_resume_requests (
  request_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  task_id text NOT NULL,
  checkpoint_id text NOT NULL,
  requested_by text NOT NULL,
  reason text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','honoured','superseded','cancelled')),
  honoured_fencing_token bigint,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK ((status = 'pending') = (resolved_at IS NULL)));
CREATE INDEX IF NOT EXISTS harness_resume_requests_session_idx ON exec.harness_resume_requests (tenant_id, session_id, created_at DESC);
-- at most one pending request per session
CREATE UNIQUE INDEX IF NOT EXISTS harness_resume_requests_pending_uq ON exec.harness_resume_requests (tenant_id, session_id) WHERE status = 'pending';
ALTER TABLE exec.harness_resume_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE exec.harness_resume_requests FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'exec' AND tablename = 'harness_resume_requests' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON exec.harness_resume_requests USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE ON exec.harness_resume_requests TO aeip_app;

-- Budget limit changes above the risk-tier default need a human approver (Inbox approval). The request keeps the
-- proposed limits and the approval it waits for; it is applied through BudgetManager only once that approval is
-- approved (status applied), rejected/expired approvals close it (status rejected).
CREATE TABLE IF NOT EXISTS exec.harness_budget_requests (
  request_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  scope_kind text NOT NULL CHECK (scope_kind IN ('task','agent_run')),
  scope_id text NOT NULL,
  risk_tier text NOT NULL CHECK (risk_tier IN ('T0','T1','T2','T3','T4')),
  current_limits jsonb NOT NULL,
  proposed_limits jsonb NOT NULL,
  tier_default jsonb NOT NULL,
  reserve_pct numeric,
  reason text NOT NULL,
  requested_by text NOT NULL,
  approval_id text NOT NULL,
  inbox_item_id text NOT NULL,
  package_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','applied','rejected')),
  decided_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK ((status = 'pending') = (resolved_at IS NULL)));
CREATE INDEX IF NOT EXISTS harness_budget_requests_scope_idx ON exec.harness_budget_requests (tenant_id, scope_kind, scope_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS harness_budget_requests_pending_uq ON exec.harness_budget_requests (tenant_id, scope_kind, scope_id) WHERE status = 'pending';
ALTER TABLE exec.harness_budget_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE exec.harness_budget_requests FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'exec' AND tablename = 'harness_budget_requests' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON exec.harness_budget_requests USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE ON exec.harness_budget_requests TO aeip_app;
