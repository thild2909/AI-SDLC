-- 0024 Knowledge Graph on PostgreSQL (services/intelligence/ai msn_ai/knowledge/pg_store.py, PgKgStore).
-- The runtime KG store moves from Neo4j to the typed tables of 0008 (ADR-003: PostgreSQL + recursive CTE until the
-- docs/03 §13.4 thresholds are measured). This migration aligns 0008 with the KgStore contract the Neo4j store had:
--   * nodes.name            display text (props.name | term | path | title | identity_key) + text search index
--   * validity windows      drop `valid_until > valid_from`: expiring a node/edge at the instant it became valid is a
--                           legal (empty) window in the contract (in-memory and former Neo4j stores accept it)
--   * indexes               validity (as-of queries), props containment, anchors by relation
--   * RLS                   FORCE on every kg table (policies from 0008 unchanged)

ALTER TABLE kg.nodes ADD COLUMN IF NOT EXISTS name text NOT NULL DEFAULT '';

DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT c.conrelid::regclass AS tbl, c.conname FROM pg_constraint c
           JOIN pg_namespace n ON n.oid = c.connamespace
           WHERE n.nspname = 'kg' AND c.contype = 'c'
             AND pg_get_constraintdef(c.oid) LIKE '%valid_until > valid_from%' LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS kg_nodes_valid_idx ON kg.nodes (tenant_id, valid_from, valid_until);
CREATE INDEX IF NOT EXISTS kg_nodes_props_idx ON kg.nodes USING gin (props jsonb_path_ops);
CREATE INDEX IF NOT EXISTS kg_nodes_text_idx ON kg.nodes USING gin (to_tsvector('simple', name || ' ' || identity_key));
CREATE INDEX IF NOT EXISTS kg_edges_valid_idx ON kg.edges (tenant_id, rel, valid_from, valid_until);
CREATE INDEX IF NOT EXISTS kg_anchors_tenant_idx ON kg.anchors (tenant_id, relation);

ALTER TABLE kg.nodes FORCE ROW LEVEL SECURITY;
ALTER TABLE kg.edges FORCE ROW LEVEL SECURITY;
ALTER TABLE kg.anchors FORCE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA kg TO aeip_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON kg.nodes, kg.edges, kg.anchors TO aeip_app;
