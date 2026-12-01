// 0002 relationship indexes for the Knowledge Graph (owned by services/intelligence/ai msn_ai/knowledge, Neo4jKgStore).
// Edges carry tenantId + validity windows; anchors are (:Exec)-[:ANCHORS {relation, tenantId, createdAt}]->(:Eng).
// Relationship-property indexes speed up tenant-scoped anchor lookups and as-of (validity) filtering on hot relations.
CREATE INDEX anchors_tenant IF NOT EXISTS FOR ()-[r:ANCHORS]-() ON (r.tenantId, r.relation);
CREATE INDEX depends_on_valid IF NOT EXISTS FOR ()-[r:DEPENDS_ON]-() ON (r.tenantId, r.validFrom, r.validUntil);
CREATE INDEX contains_valid IF NOT EXISTS FOR ()-[r:CONTAINS]-() ON (r.tenantId, r.validFrom, r.validUntil);
CREATE INDEX exposes_valid IF NOT EXISTS FOR ()-[r:EXPOSES]-() ON (r.tenantId, r.validFrom, r.validUntil);
