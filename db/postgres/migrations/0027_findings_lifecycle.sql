-- 0027 findings lifecycle: evidence-backed findings with ORTHOGONAL statuses + first-class retests
-- (docs/architecture/01-repo-analysis.md §8 AX2/AX3, 11-repo-strengths-verification.md §10).
-- Owned by services/control-plane/platform src/evidence/findings.ts (rules enforced in code, see its tests).
--   * disposition          : what a human/agent decided (open | accepted_risk | false_positive | wont_fix | fixed)
--   * verification_status  : what re-runs proved (unverified | reproduced | fix_verified | regressed)
--   * proof_level          : P0..P4, computed by code from the evidence (never set by an agent)
--   * publication          : internal | reported
-- `fixed` requires a not_reproduced retest (>=1 evidence id) after the latest still_present retest; a later
-- still_present retest regresses the finding (verification_status=regressed, disposition back to open).
-- accepted_risk / false_positive / wont_fix require a human actor and a reason (CHECK below + code).
-- evidence.finding_retests is append-only (trigger, as for evidence.evidence in 0004).

CREATE TABLE IF NOT EXISTS evidence.findings (
  finding_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  work_item_id text NOT NULL,
  task_id text,
  source text NOT NULL CHECK (source IN ('security_scan', 'review', 'verifier', 'test', 'human')),
  category text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('info', 'low', 'medium', 'high', 'critical')),
  title text NOT NULL,
  fingerprint text NOT NULL CHECK (length(fingerprint) > 0),
  disposition text NOT NULL DEFAULT 'open' CHECK (disposition IN ('open', 'accepted_risk', 'false_positive', 'wont_fix', 'fixed')),
  disposition_reason text,
  disposition_by text,
  disposition_at timestamptz,
  verification_status text NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('unverified', 'reproduced', 'fix_verified', 'regressed')),
  proof_level text NOT NULL DEFAULT 'P0' CHECK (proof_level IN ('P0', 'P1', 'P2', 'P3', 'P4')),
  publication text NOT NULL DEFAULT 'internal' CHECK (publication IN ('internal', 'reported')),
  acceptance_refs text[] NOT NULL DEFAULT '{}',
  evidence_ids text[] NOT NULL DEFAULT '{}',
  counterevidence_ids text[] NOT NULL DEFAULT '{}',
  reported_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, work_item_id, fingerprint),
  CHECK (disposition NOT IN ('accepted_risk', 'false_positive', 'wont_fix')
         OR (disposition_reason IS NOT NULL AND length(disposition_reason) > 0 AND disposition_by LIKE 'human:%')),
  CHECK (disposition <> 'fixed' OR verification_status = 'fix_verified'));
CREATE INDEX IF NOT EXISTS findings_work_item_idx ON evidence.findings (tenant_id, work_item_id);

CREATE TABLE IF NOT EXISTS evidence.finding_retests (
  retest_id text PRIMARY KEY,
  seq bigserial NOT NULL,
  tenant_id text NOT NULL,
  finding_id text NOT NULL REFERENCES evidence.findings,
  result text NOT NULL CHECK (result IN ('still_present', 'not_reproduced', 'inconclusive')),
  evidence_ids text[] NOT NULL CHECK (cardinality(evidence_ids) >= 1),
  commit_sha text,
  run_at timestamptz NOT NULL,
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS finding_retests_finding_idx ON evidence.finding_retests (tenant_id, finding_id, run_at, seq);
DROP TRIGGER IF EXISTS finding_retests_append_only ON evidence.finding_retests;
CREATE TRIGGER finding_retests_append_only BEFORE UPDATE OR DELETE ON evidence.finding_retests
  FOR EACH ROW EXECUTE FUNCTION evidence.forbid_mutation();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['findings','finding_retests'] LOOP
    EXECUTE format('ALTER TABLE evidence.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE evidence.%I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'evidence' AND tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON evidence.%I USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', t);
    END IF;
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON evidence.findings TO aeip_app;
GRANT SELECT, INSERT ON evidence.finding_retests TO aeip_app;
GRANT USAGE, SELECT ON SEQUENCE evidence.finding_retests_seq_seq TO aeip_app;
