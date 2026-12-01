-- 0015 harness runtime: harness sessions (StartTask idempotency, resume across runner restarts) and the
-- side-effect ledger (reconcile by idempotency key after a crash). Owned by services/execution-plane/harness-runner (Go).
-- Complements exec.agent_runs / tool_invocations / checkpoints / journal / task_fences from 0009.
-- Idempotent (IF NOT EXISTS / guarded policies) so it can be applied by tests before tools/migrate.py runs.

CREATE TABLE IF NOT EXISTS exec.harness_sessions (
  session_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  task_id text NOT NULL,
  work_item_id text NOT NULL,
  idempotency_key text NOT NULL,
  fencing_token bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('queued','provisioning','running','pausing','paused','ready_for_verification',
                                       'escalated','refused','failed','cancelled')),
  adapter text NOT NULL,
  sandbox_profile text NOT NULL,
  contract jsonb NOT NULL,
  contract_hash text NOT NULL,
  agent_run_id text,
  last_checkpoint_id text,
  outcome jsonb,
  runner_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key));
CREATE INDEX IF NOT EXISTS harness_sessions_task_idx ON exec.harness_sessions (tenant_id, task_id, created_at DESC);
ALTER TABLE exec.harness_sessions ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'exec' AND tablename = 'harness_sessions' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON exec.harness_sessions USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
  END IF;
END $$;

-- Side-effect ledger: a row is written (pending) BEFORE an SE2+ tool call is invoked and committed after.
-- After a crash, pending rows are reconciled through ToolGateway.Reconcile(idempotency_key) instead of re-running.
CREATE TABLE IF NOT EXISTS exec.side_effects (
  tenant_id text NOT NULL,
  task_id text NOT NULL,
  idempotency_key text NOT NULL,
  agent_run_id text NOT NULL,
  call_id text NOT NULL,
  capability text NOT NULL,
  side_effect_class text NOT NULL CHECK (side_effect_class IN ('SE0','SE1','SE2','SE3','SE4')),
  args_hash text NOT NULL,
  policy_decision_id text,
  status text NOT NULL CHECK (status IN ('pending','committed','failed','reconciled')),
  result jsonb,
  fencing_token bigint NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  committed_at timestamptz,
  PRIMARY KEY (tenant_id, task_id, idempotency_key));
CREATE INDEX IF NOT EXISTS side_effects_pending_idx ON exec.side_effects (tenant_id, task_id) WHERE status = 'pending';
ALTER TABLE exec.side_effects ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'exec' AND tablename = 'side_effects' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON exec.side_effects USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
  END IF;
END $$;
-- The ledger is never deleted by the application.
REVOKE DELETE ON exec.side_effects FROM aeip_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON exec.harness_sessions TO aeip_app;
GRANT SELECT, INSERT, UPDATE ON exec.side_effects TO aeip_app;
