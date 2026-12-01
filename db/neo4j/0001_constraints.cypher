// Engineering Knowledge Graph + Execution Evidence Graph (docs/03 §13, docs/08 §8) on Neo4j 5.
// Every node carries tenantId + identityKey (computed by code, never by agents); uniqueness is per tenant.
// Label = node kind. Two graphs distinguished by the extra label :Eng or :Exec.

CREATE CONSTRAINT eng_identity IF NOT EXISTS FOR (n:Eng) REQUIRE (n.tenantId, n.kind, n.identityKey) IS UNIQUE;
CREATE CONSTRAINT exec_identity IF NOT EXISTS FOR (n:Exec) REQUIRE (n.tenantId, n.kind, n.identityKey) IS UNIQUE;
CREATE CONSTRAINT node_id IF NOT EXISTS FOR (n:KgNode) REQUIRE n.nodeId IS UNIQUE;
CREATE INDEX node_tenant IF NOT EXISTS FOR (n:KgNode) ON (n.tenantId);
CREATE INDEX node_kind IF NOT EXISTS FOR (n:KgNode) ON (n.tenantId, n.kind);
CREATE INDEX node_valid IF NOT EXISTS FOR (n:KgNode) ON (n.validFrom, n.validUntil);
CREATE FULLTEXT INDEX node_text IF NOT EXISTS FOR (n:KgNode) ON EACH [n.name, n.identityKey];
