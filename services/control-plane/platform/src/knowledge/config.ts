/**
 * Typed environment of the knowledge module (zod). Kept beside the module so the shared PlatformConfig schema does not
 * change; MSN_ENV comes from PlatformConfig.
 *
 *   MSN_KNOWLEDGE_STAGE_GATE              stage-gate projector on/off (default: on in local/dev, off in test/staging/prod)
 *   MSN_KNOWLEDGE_STAGE_GATE_INTERVAL_MS  projector tick (default 5000; 0 = off)
 *   MSN_KNOWLEDGE_STAGE_GATE_BACKFILL     project the whole event history of tenants with no stage-gate version yet (default false)
 *   MSN_KNOWLEDGE_AI_URL                  AI service HTTP base URL for document ingestion (default http://localhost:8090 in
 *                                         local/dev, empty otherwise = uploads are stored and marked failed "not configured")
 *   MSN_KNOWLEDGE_AI_TOKEN                bearer for the AI service (default MSN_SERVICE_TOKEN; sent with x-msn-tenant)
 *   MSN_KNOWLEDGE_AI_TIMEOUT_MS           ingest call deadline (default 120000)
 *   MSN_KNOWLEDGE_MAX_UPLOAD_BYTES        largest accepted document (default 2.5 MiB: base64 must fit the 4 MiB request body)
 */
import { z } from 'zod';

type Env = 'local' | 'dev' | 'test' | 'staging' | 'prod';
const flag = z.enum(['true', 'false', '1', '0']).optional();

const Schema = z.object({
  MSN_KNOWLEDGE_STAGE_GATE: flag,
  MSN_KNOWLEDGE_STAGE_GATE_BACKFILL: flag,
  MSN_KNOWLEDGE_STAGE_GATE_INTERVAL_MS: z.coerce.number().int().nonnegative().default(5000),
  MSN_KNOWLEDGE_AI_URL: z.string().url().or(z.literal('')).optional(),
  MSN_KNOWLEDGE_AI_TOKEN: z.string().optional(),
  MSN_SERVICE_TOKEN: z.string().optional(),
  MSN_KNOWLEDGE_AI_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  MSN_KNOWLEDGE_MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(Math.floor(2.5 * 1024 * 1024)),
});

export interface KnowledgeConfig {
  stageGate: boolean; stageGateIntervalMs: number; stageGateBackfill: boolean; aiUrl: string | null; aiToken: string | undefined; aiTimeoutMs: number; maxUploadBytes: number;
}

export function loadKnowledgeConfig(msnEnv: Env, env: Record<string, string | undefined> = process.env): KnowledgeConfig {
  const r = Schema.safeParse(env);
  if (!r.success) throw new Error(`invalid knowledge configuration: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const c = r.data;
  const devLike = msnEnv === 'local' || msnEnv === 'dev';
  const stageGate = c.MSN_KNOWLEDGE_STAGE_GATE === undefined ? devLike : c.MSN_KNOWLEDGE_STAGE_GATE === 'true' || c.MSN_KNOWLEDGE_STAGE_GATE === '1';
  const aiUrl = c.MSN_KNOWLEDGE_AI_URL === undefined ? (devLike ? 'http://localhost:8090' : null) : c.MSN_KNOWLEDGE_AI_URL || null;
  return {
    stageGate, stageGateIntervalMs: c.MSN_KNOWLEDGE_STAGE_GATE_INTERVAL_MS, stageGateBackfill: c.MSN_KNOWLEDGE_STAGE_GATE_BACKFILL === 'true' || c.MSN_KNOWLEDGE_STAGE_GATE_BACKFILL === '1', aiUrl, aiToken: c.MSN_KNOWLEDGE_AI_TOKEN || c.MSN_SERVICE_TOKEN || undefined,
    aiTimeoutMs: c.MSN_KNOWLEDGE_AI_TIMEOUT_MS, maxUploadBytes: c.MSN_KNOWLEDGE_MAX_UPLOAD_BYTES,
  };
}
