-- 0004 evidence: S13 Verification & Evidence store (docs/08 §6, docs/03 §9).
-- Owned by @aeip/evidence. evidence.approvals is owned by another module (not created here).
-- Deviations from docs/08 §6 (see packages/evidence/README.md):
--   * evidence.evidence carries method, params, artifacts-free hash inputs (params, summary) and
--     lineage_key so the content hash can be re-verified and evidence_version computed per lineage.
--   * evidence.verification_ledger (append-only verdicts tied to a commit SHA, docs/09 S7-4).
--   * Append-only enforced by trigger for evidence.evidence, evidence.evidence_artifacts, evidence.verification_ledger.

CREATE OR REPLACE FUNCTION evidence.forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'evidence.% is append-only (% rejected)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TABLE evidence.evidence (
  evidence_id text PRIMARY KEY CHECK (evidence_id ~ '^ev_[0-9a-f]{64}$'),
  tenant_id text NOT NULL, project_id text NOT NULL,
  subject_kind text NOT NULL, subject_id text NOT NULL,
  operation text NOT NULL, method text NOT NULL, params jsonb NOT NULL DEFAULT '{}', params_hash text,
  result text NOT NULL CHECK (result IN ('passed','failed','skipped','not_run','blocked','waived')),
  confidence text NOT NULL CHECK (confidence IN ('observed','derived','inferred')),
  authority text NOT NULL CHECK (authority IN ('repo','ci','our_run','telemetry','human_review','outside_service','model_reasoning')),
  environment jsonb NOT NULL, coverage jsonb, limitations jsonb NOT NULL DEFAULT '[]',
  links text[] NOT NULL DEFAULT '{}', carries_untrusted_content boolean NOT NULL DEFAULT false,
  summary text NOT NULL DEFAULT '',
  lineage_key text NOT NULL,
  evidence_version int NOT NULL DEFAULT 1 CHECK (evidence_version >= 1),
  producer jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, lineage_key, evidence_version));
CREATE INDEX evidence_subject_idx ON evidence.evidence (tenant_id, subject_kind, subject_id);
ALTER TABLE evidence.evidence ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON evidence.evidence USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
CREATE TRIGGER evidence_append_only BEFORE UPDATE OR DELETE ON evidence.evidence
  FOR EACH ROW EXECUTE FUNCTION evidence.forbid_mutation();

CREATE TABLE evidence.artifacts (
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'), tenant_id text NOT NULL,
  s3_key text NOT NULL, size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  content_type text, object_lock boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, sha256));
ALTER TABLE evidence.artifacts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON evidence.artifacts USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE evidence.evidence_artifacts (
  evidence_id text NOT NULL REFERENCES evidence.evidence, tenant_id text NOT NULL, sha256 text NOT NULL,
  role text NOT NULL CHECK (role IN ('baseline','proof','verification','supporting','counterevidence')),
  content_type text,                           -- as referenced by the evidence (part of the content hash)
  position int NOT NULL DEFAULT 0, PRIMARY KEY (evidence_id, sha256, role),
  FOREIGN KEY (tenant_id, sha256) REFERENCES evidence.artifacts (tenant_id, sha256));
ALTER TABLE evidence.evidence_artifacts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON evidence.evidence_artifacts USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
CREATE TRIGGER evidence_artifacts_append_only BEFORE UPDATE OR DELETE ON evidence.evidence_artifacts
  FOR EACH ROW EXECUTE FUNCTION evidence.forbid_mutation();

CREATE TABLE evidence.bindings (             -- evidence → AC / task / gate
  tenant_id text NOT NULL, evidence_id text NOT NULL REFERENCES evidence.evidence,
  target_kind text NOT NULL, target_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('baseline','proof','verification','supporting','counterevidence')),
  bound_at timestamptz NOT NULL DEFAULT now(), withdrawn_at timestamptz, withdrawn_reason text,
  PRIMARY KEY (evidence_id, target_kind, target_id));
CREATE INDEX bindings_target_idx ON evidence.bindings (tenant_id, target_kind, target_id);
ALTER TABLE evidence.bindings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON evidence.bindings USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE evidence.unknowns (
  unknown_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text, work_item_id text,
  question text NOT NULL, severity text NOT NULL CHECK (severity IN ('low','medium','high')),
  status text NOT NULL CHECK (status IN ('open','investigating','blocked','contradicted','resolved')),
  probes jsonb NOT NULL DEFAULT '[]', evidence_for text[] DEFAULT '{}', evidence_against text[] DEFAULT '{}',
  resolution text, resolution_evidence text[], revision int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'resolved' OR (resolution IS NOT NULL AND cardinality(resolution_evidence) >= 1)));
CREATE INDEX unknowns_task_idx ON evidence.unknowns (tenant_id, task_id);
ALTER TABLE evidence.unknowns ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON evidence.unknowns USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE evidence.gate_results (
  gate_result_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text, work_item_id text,
  gate text NOT NULL CHECK (gate IN ('G0','G1','G2','G3','G4','G5','G6','GD')),
  status text NOT NULL CHECK (status IN ('passed','failed','waived','blocked','stale')),
  proof_level text CHECK (proof_level IS NULL OR proof_level IN ('P0','P1','P2','P3','P4')),
  evidence_ids text[] NOT NULL, evidence_versions jsonb NOT NULL,   -- → stale propagation
  reasons jsonb NOT NULL DEFAULT '[]',
  waiver_approval_id text, evaluated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'waived' OR waiver_approval_id IS NOT NULL));
CREATE INDEX gate_results_task_idx ON evidence.gate_results (tenant_id, task_id);
ALTER TABLE evidence.gate_results ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON evidence.gate_results USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE evidence.coverage_ledger (       -- absent row = unexamined
  tenant_id text NOT NULL, ac_id text NOT NULL, spec_id text NOT NULL, spec_version int NOT NULL,
  method text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('passed','failed','skipped','not_run','blocked','waived')),
  evidence_id text, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, spec_id, spec_version, ac_id, method));
ALTER TABLE evidence.coverage_ledger ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON evidence.coverage_ledger USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE evidence.verification_ledger (   -- append-only verdicts tied to a commit
  ledger_id bigserial PRIMARY KEY, tenant_id text NOT NULL,
  subject_kind text NOT NULL, subject_id text NOT NULL,
  commit_sha text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{7,64}$'),
  verdict text NOT NULL CHECK (verdict IN ('verified','failed','inconclusive','stale','waived')),
  how_verified text NOT NULL, evidence_ids text[] NOT NULL DEFAULT '{}',
  recorded_by text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (verdict NOT IN ('verified','waived') OR cardinality(evidence_ids) >= 1));
CREATE INDEX verification_ledger_subject_idx ON evidence.verification_ledger (tenant_id, subject_kind, subject_id, ledger_id);
ALTER TABLE evidence.verification_ledger ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON evidence.verification_ledger USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
CREATE TRIGGER verification_ledger_append_only BEFORE UPDATE OR DELETE ON evidence.verification_ledger
  FOR EACH ROW EXECUTE FUNCTION evidence.forbid_mutation();
GRANT USAGE, SELECT ON SEQUENCE evidence.verification_ledger_ledger_id_seq TO aeip_app;
