-- 0053 Knowledge access hardening (fix-forward of 0050, docs/modules/knowledge.md).
--
-- 0050's single policy on knowledge.role_domain_access let a tenant UPDATE / DELETE the platform default rows
-- (tenant_id = 'global_msn') because USING applied to every command. Reads still see the defaults; writes are now
-- confined to the caller's own tenant rows. Also adds the stage-gate projector cursor (platform src/knowledge,
-- replaces its in-memory cursor) and the persisted safety-scan flags of ingested chunks.

DROP POLICY IF EXISTS tenant_isolation ON knowledge.role_domain_access;
CREATE POLICY rda_read ON knowledge.role_domain_access FOR SELECT
  USING (tenant_id = aeip_tenant() OR tenant_id = 'global_msn');
CREATE POLICY rda_insert ON knowledge.role_domain_access FOR INSERT
  WITH CHECK (tenant_id = aeip_tenant());
CREATE POLICY rda_update ON knowledge.role_domain_access FOR UPDATE
  USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
CREATE POLICY rda_delete ON knowledge.role_domain_access FOR DELETE
  USING (tenant_id = aeip_tenant());

-- stage-gate projector cursor (one row per tenant)
CREATE TABLE knowledge.projection_cursors (
  tenant_id     text PRIMARY KEY,
  last_seq      bigint NOT NULL DEFAULT 0,
  last_event_id text,
  projected     bigint NOT NULL DEFAULT 0,
  last_error    text,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE knowledge.projection_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.projection_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge.projection_cursors
  USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON knowledge.projection_cursors TO aeip_app;

-- prompt-injection / instruction-like findings of the ingestion safety scan (retrieval marks such chunks UNTRUSTED)
ALTER TABLE knowledge.chunks ADD COLUMN flags text[] NOT NULL DEFAULT '{}';
