-- 0014 evaluation: benchmark reports + Loop C (candidate → shadow → held-out → owner approval → adopt → rollback).
-- Owned by services/intelligence/ai msn_ai/evaluation. docs/03 §15.3, docs/05 E6.3–E6.4, docs/09 §9.
-- Platform-wide changes (harness config, router weights) use the reserved tenant id 'platform'.
CREATE SCHEMA IF NOT EXISTS evaluation;
GRANT USAGE ON SCHEMA evaluation TO aeip_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA evaluation GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aeip_app;

CREATE TABLE IF NOT EXISTS evaluation.benchmark_reports (
  report_id text PRIMARY KEY, tenant_id text NOT NULL,
  config text NOT NULL, revision text, heldout boolean NOT NULL DEFAULT false, simulated boolean NOT NULL DEFAULT false,
  report jsonb NOT NULL, gate_exit_code int CHECK (gate_exit_code IS NULL OR gate_exit_code IN (0, 1, 2, 3)),
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS benchmark_reports_cfg_idx ON evaluation.benchmark_reports (tenant_id, config, created_at);
ALTER TABLE evaluation.benchmark_reports ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON evaluation.benchmark_reports;
CREATE POLICY tenant_isolation ON evaluation.benchmark_reports USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE IF NOT EXISTS evaluation.loop_c_candidates (
  candidate_id text PRIMARY KEY, tenant_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('prompt','skill','harness_config','router_weights','memory_profile','dspy_program')),
  target text NOT NULL, base_version int NOT NULL CHECK (base_version >= 0),
  state text NOT NULL CHECK (state IN ('proposed','shadow','evaluated','approved','adopted','rolled_back','rejected')),
  proposed_by text NOT NULL, doc jsonb NOT NULL,                  -- full CandidateChange (payload, shadow, evaluation, approval)
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS loop_c_candidates_target_idx ON evaluation.loop_c_candidates (tenant_id, target, created_at);
ALTER TABLE evaluation.loop_c_candidates ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON evaluation.loop_c_candidates;
CREATE POLICY tenant_isolation ON evaluation.loop_c_candidates USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE IF NOT EXISTS evaluation.loop_c_adoptions (
  tenant_id text NOT NULL, target text NOT NULL, version int NOT NULL CHECK (version >= 1),
  candidate_id text NOT NULL REFERENCES evaluation.loop_c_candidates (candidate_id),
  adopted_by text NOT NULL, adopted_at timestamptz NOT NULL, rolled_back_at timestamptz,
  PRIMARY KEY (tenant_id, target, version),
  CHECK (rolled_back_at IS NULL OR rolled_back_at >= adopted_at));
ALTER TABLE evaluation.loop_c_adoptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON evaluation.loop_c_adoptions;
CREATE POLICY tenant_isolation ON evaluation.loop_c_adoptions USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- Append-only audit of every Loop C transition ("no change adopted outside the process", docs/05 E6.4).
CREATE TABLE IF NOT EXISTS evaluation.loop_c_events (
  event_id bigserial PRIMARY KEY, tenant_id text NOT NULL, candidate_id text NOT NULL,
  event text NOT NULL, actor text NOT NULL, detail jsonb NOT NULL DEFAULT '{}', at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS loop_c_events_cand_idx ON evaluation.loop_c_events (tenant_id, candidate_id, event_id);
ALTER TABLE evaluation.loop_c_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON evaluation.loop_c_events;
CREATE POLICY tenant_isolation ON evaluation.loop_c_events USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA evaluation TO aeip_app;
GRANT USAGE, SELECT ON SEQUENCE evaluation.loop_c_events_event_id_seq TO aeip_app;
REVOKE UPDATE, DELETE ON evaluation.loop_c_events FROM aeip_app;
