-- 0043 End-to-end traceability (docs/modules/traceability.md).
--   * KG vocabulary (msn_ai/knowledge/vocabulary.py): two stateless evidence kinds — `project` (root of the backlog
--     hierarchy) and `design` (architect / designer / database design artifacts of a story). CONTAINS, DEPENDS_ON and
--     AFFECTS may now also link two evidence nodes (project CONTAINS epic CONTAINS feature CONTAINS story, story
--     DEPENDS_ON story, incident AFFECTS release); the relation set itself is unchanged.
--   * work.spec_requirements: typed BR / FR / NFR requirements of a story's spec, persisted by the platform from the
--     spec approval package (`spec:<workItemId>` approvals; the orchestrator keeps the spec in workflow state) —
--     proposed on request, approved / rejected with the decision, superseded by a later spec version.
--   * work.trace_projection_cursors: per-tenant cursor of the traceability projector (event log seq → KG).

-- ---------------------------------------------------------------- KG node kinds
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT c.conname FROM pg_constraint c
           WHERE c.conrelid = 'kg.nodes'::regclass AND c.contype = 'c'
             AND pg_get_constraintdef(c.oid) LIKE '%graph%'
             AND pg_get_constraintdef(c.oid) LIKE '%''recovery''%' LOOP
    EXECUTE format('ALTER TABLE kg.nodes DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;
ALTER TABLE kg.nodes ADD CONSTRAINT kg_nodes_kind_check CHECK (
  (graph = 'engineering' AND kind IN ('repository','module','component','service','api_endpoint','datastore','table',
    'dependency','technology','adr','requirement','glossary_term','team','environment'))
  OR
  (graph = 'evidence' AND kind IN ('work_item','spec','task','plan','agent_run','tool_call','code_change','test_run',
    'evidence','finding','unknown','hypothesis','approval','release','incident','failure','recovery',
    'project','design')));

-- ---------------------------------------------------------------- typed requirements of a spec
CREATE TABLE IF NOT EXISTS work.spec_requirements (
  tenant_id text NOT NULL,
  project_id text,
  work_item_id text NOT NULL,
  spec_id text NOT NULL,
  spec_version int NOT NULL CHECK (spec_version >= 0),
  requirement_id text NOT NULL CHECK (length(requirement_id) BETWEEN 1 AND 64),
  kind text NOT NULL CHECK (kind IN ('business','functional','non_functional')),
  text text NOT NULL,
  priority text,
  acceptance_refs text[] NOT NULL DEFAULT '{}',
  source text,
  status text NOT NULL CHECK (status IN ('proposed','approved','rejected','superseded')),
  approval_id text,
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, spec_id, spec_version, requirement_id));
CREATE INDEX IF NOT EXISTS spec_requirements_wi_idx ON work.spec_requirements (tenant_id, work_item_id, spec_version DESC);
ALTER TABLE work.spec_requirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE work.spec_requirements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.spec_requirements USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON work.spec_requirements TO aeip_app;

-- ---------------------------------------------------------------- projector cursor
CREATE TABLE IF NOT EXISTS work.trace_projection_cursors (
  tenant_id text PRIMARY KEY,
  last_seq bigint NOT NULL DEFAULT 0,
  last_event_id text,
  projected bigint NOT NULL DEFAULT 0,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now());
-- RLS enabled, not forced: the projector discovers tenants with pending events as the owner (like the outbox relay)
ALTER TABLE work.trace_projection_cursors ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.trace_projection_cursors USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON work.trace_projection_cursors TO aeip_app;
