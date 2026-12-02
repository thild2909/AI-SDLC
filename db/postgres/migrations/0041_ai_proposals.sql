-- 0041 AI proposals (human-in-the-loop; nothing here acts on its own).
--   * monitoring.incidents.ai_rca: the Monitoring Agent's root-cause hypotheses (AI service AnalyzeIncident, role
--     `monitoring`), stored next to the deterministic `rca`. Written by the platform after the deterministic RCA; a
--     proposal only — rollbacks stay manual.
--   * work.decomposition_proposals: the Product Agent's decomposition of an epic (→ features) or a feature (→ stories)
--     (AI service DecomposeBacklog). Children are created only for the items a human accepts.
ALTER TABLE monitoring.incidents ADD COLUMN IF NOT EXISTS ai_rca jsonb;

CREATE TABLE IF NOT EXISTS work.decomposition_proposals (
  proposal_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  work_item_id text NOT NULL REFERENCES work.work_items (work_item_id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'accepted', 'dismissed')),
  child_level text NOT NULL CHECK (child_level IN ('feature', 'story')),
  decided_by text NOT NULL CHECK (decided_by IN ('model', 'rule')),
  agent_run_id text,
  items jsonb NOT NULL,
  notes jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_by_principal text,
  decided_at timestamptz,
  -- accepted proposal ref → created work item id
  created_items jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS decomposition_proposals_wi_idx ON work.decomposition_proposals (tenant_id, work_item_id, created_at DESC);
ALTER TABLE work.decomposition_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE work.decomposition_proposals FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'work' AND tablename = 'decomposition_proposals' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON work.decomposition_proposals USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE ON work.decomposition_proposals TO aeip_app;
