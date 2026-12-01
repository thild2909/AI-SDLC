-- 0021 (part 2) context & models: model-provider credentials (docs/modules/context-models.md "Provider credentials").
-- Same migration number as 0021_context_models.sql (assigned to the Context & Models module); applied after it.
--   llm.provider_credentials  per-tenant provider settings + API key as an ENVELOPE (AES-256-GCM data key wrapped by the
--                             gateway KEK; scheme shared with platform src/admin/crypto.ts). Keys are write-only: only
--                             the envelope, its key id and timestamps are stored — never plaintext. A pending change (prod
--                             environments: waiting for an Inbox approval) is held in `pending` (envelope too) until approved.
-- Written/read only by the Model Gateway admin API (msn_model_gateway.credentials), under RLS.
CREATE TABLE IF NOT EXISTS llm.provider_credentials (
  tenant_id text NOT NULL,
  provider_id text NOT NULL CHECK (provider_id ~ '^[a-z0-9][a-z0-9-]*$'),
  kind text NOT NULL CHECK (kind IN ('anthropic','openai','deepseek','gemini','mistral','azure','bedrock','ollama','openrouter','groq','xai')),
  api_base text,
  region text,
  enabled boolean NOT NULL DEFAULT true,
  envelope jsonb,                                    -- {v,alg,kid,wrappedDek,dekIv,dekTag,iv,tag,ct}; NULL = no stored credential
  key_kid text,
  credential_updated_at timestamptz,
  credential_updated_by text,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  pending jsonb,                                     -- {op:set|clear, kind, api_base, region, enabled, envelope?, version, requested_by, requested_at, approval_id?}
  last_test jsonb,                                   -- {ok, detail, latencyMs, at}
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, provider_id),
  CHECK ((envelope IS NULL) = (key_kid IS NULL)));
ALTER TABLE llm.provider_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm.provider_credentials FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON llm.provider_credentials;
CREATE POLICY tenant_isolation ON llm.provider_credentials USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON llm.provider_credentials TO aeip_app;
