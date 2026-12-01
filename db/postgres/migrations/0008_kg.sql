-- 0008 Knowledge Graph (docs/08 §8, docs/03 §13): engineering graph + execution evidence graph + anchors.
-- Closed node-kind and edge vocabularies, edge source provenance, no self loops, validity windows.
-- Deviations from docs/08 §8 (see packages/kg/README.md): edges carry valid_from/valid_until for temporal
-- queries; anchors.relation is a closed set; node state values are constrained per kind; edge/anchor FKs are
-- composite (tenant_id, node_id) so an edge can never join nodes of different tenants.

CREATE TABLE kg.nodes (
  node_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text,
  graph text NOT NULL CHECK (graph IN ('engineering','evidence')),
  kind text NOT NULL,
  identity_key text NOT NULL CHECK (length(identity_key) > 0),
  props jsonb NOT NULL DEFAULT '{}',
  state text,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, graph, kind, identity_key),
  UNIQUE (tenant_id, node_id),
  CHECK (valid_until IS NULL OR valid_until > valid_from),
  CHECK (
    (graph = 'engineering' AND kind IN ('repository','module','component','service','api_endpoint','datastore','table',
      'dependency','technology','adr','requirement','glossary_term','team','environment'))
    OR
    (graph = 'evidence' AND kind IN ('work_item','spec','task','plan','agent_run','tool_call','code_change','test_run',
      'evidence','finding','unknown','hypothesis','approval','release','incident','failure','recovery'))),
  CHECK (state IS NULL OR CASE kind
    WHEN 'adr' THEN state IN ('proposed','accepted','superseded','deprecated','rejected')
    WHEN 'requirement' THEN state IN ('draft','approved','satisfied','withdrawn')
    WHEN 'work_item' THEN state IN ('open','in_progress','done','cancelled')
    WHEN 'task' THEN state IN ('pending','running','failed','completed','cancelled')
    WHEN 'agent_run' THEN state IN ('running','succeeded','failed','cancelled')
    WHEN 'tool_call' THEN state IN ('requested','ok','error','denied')
    WHEN 'code_change' THEN state IN ('proposed','merged','abandoned','reverted')
    WHEN 'test_run' THEN state IN ('running','passed','failed','skipped','not_run')
    WHEN 'finding' THEN state IN ('open','confirmed','fixed','dismissed')
    WHEN 'unknown' THEN state IN ('open','investigating','blocked','contradicted','resolved')
    WHEN 'hypothesis' THEN state IN ('open','supported','refuted')
    WHEN 'approval' THEN state IN ('requested','approved','rejected','expired')
    WHEN 'release' THEN state IN ('planned','deployed','rolled_back','cancelled')
    WHEN 'incident' THEN state IN ('open','mitigated','resolved')
    WHEN 'recovery' THEN state IN ('planned','applied','succeeded','failed','abandoned')
    ELSE false END)
);
CREATE INDEX kg_nodes_kind_idx ON kg.nodes (tenant_id, kind, identity_key text_pattern_ops);
CREATE INDEX kg_nodes_project_idx ON kg.nodes (tenant_id, project_id);
ALTER TABLE kg.nodes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON kg.nodes USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE kg.edges (
  tenant_id text NOT NULL,
  from_id text NOT NULL,
  to_id text NOT NULL,
  rel text NOT NULL CHECK (rel IN ('HAS','CONTAINS','EXPOSES','DEPENDS_ON','READS','WRITES','USES_TECH','DECIDED_BY',
      'AFFECTS','SATISFIES','OWNED_BY','DEPLOYED_TO','DEFINES_TERM',
      'SPAWNS','DERIVED_FROM','YIELDS','PROVES','REFUTES','COVERS','RESOLVES','APPROVED_BY','SHIPPED_IN','CAUSED','RECOVERED_BY')),
  source text NOT NULL CHECK (source IN ('code_index','manifest','adr','agent_observation','human','derived')),
  observed_at timestamptz NOT NULL DEFAULT now(),
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  PRIMARY KEY (from_id, to_id, rel),
  FOREIGN KEY (tenant_id, from_id) REFERENCES kg.nodes (tenant_id, node_id),
  FOREIGN KEY (tenant_id, to_id) REFERENCES kg.nodes (tenant_id, node_id),
  CHECK (from_id <> to_id),
  CHECK (valid_until IS NULL OR valid_until > valid_from)
);
CREATE INDEX kg_edges_to_idx ON kg.edges (tenant_id, to_id, rel);
CREATE INDEX kg_edges_from_idx ON kg.edges (tenant_id, from_id, rel);
ALTER TABLE kg.edges ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON kg.edges USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE kg.anchors (
  tenant_id text NOT NULL,
  evidence_node_id text NOT NULL,
  knowledge_node_id text NOT NULL,
  relation text NOT NULL CHECK (relation IN ('touches','modifies','tests','deploys','affects','implements','references','observed_on')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (evidence_node_id, knowledge_node_id, relation),
  FOREIGN KEY (tenant_id, evidence_node_id) REFERENCES kg.nodes (tenant_id, node_id),
  FOREIGN KEY (tenant_id, knowledge_node_id) REFERENCES kg.nodes (tenant_id, node_id)
);
CREATE INDEX kg_anchors_knowledge_idx ON kg.anchors (tenant_id, knowledge_node_id);
ALTER TABLE kg.anchors ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON kg.anchors USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- Anchors must join an evidence node to an engineering node.
CREATE OR REPLACE FUNCTION kg.check_anchor_graphs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT graph FROM kg.nodes WHERE node_id = NEW.evidence_node_id) IS DISTINCT FROM 'evidence'
     OR (SELECT graph FROM kg.nodes WHERE node_id = NEW.knowledge_node_id) IS DISTINCT FROM 'engineering' THEN
    RAISE EXCEPTION 'kg.anchors must link an evidence node to an engineering node';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER kg_anchor_graphs BEFORE INSERT OR UPDATE ON kg.anchors FOR EACH ROW EXECUTE FUNCTION kg.check_anchor_graphs();
