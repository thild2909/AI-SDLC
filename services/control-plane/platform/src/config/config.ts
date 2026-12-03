/** Typed configuration from environment variables (zod). Operational settings only — behaviour lives in code. */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Optional value where an empty string (compose `KEY: "${UNSET}"`) means unset. */
const unsetIfEmpty = <T extends z.ZodTypeAny>(t: T) => z.preprocess((v) => (v === '' ? undefined : v), t.optional());
const bool = (d: boolean) => z.enum(['true', 'false', '1', '0']).optional().transform((v) => (v === undefined ? d : v === 'true' || v === '1'));
const int = (d: number) => z.coerce.number().int().nonnegative().default(d);

function defaultProtoDir(): string {
  // src/config/config.ts or dist/config/config.js → walk up to <repo>/api/proto
  const here = dirname(fileURLToPath(import.meta.url));
  let dir = here;
  for (let i = 0; i < 10; i++) {
    const p = resolve(dir, 'api/proto');
    if (existsSync(resolve(p, 'msn/platform/v1/platform.proto'))) return p;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(here, '../../../../../api/proto');
}

/** Inbound gRPC bearer token acceptable outside local/dev/test: long enough and not an obvious dev placeholder. */
export const isStrongGrpcToken = (t: string | undefined): boolean => !!t && t.trim().length >= 16 && !/dev|changeme|password|secret|example|test/i.test(t);

export const EnvSchema = z.object({
  MSN_ENV: z.enum(['local', 'dev', 'test', 'staging', 'prod']).default('local'),
  MSN_VERSION: z.string().default('0.1.0'),
  MSN_REVISION: z.string().default('dev'),
  MSN_PLATFORM_HTTP_PORT: int(8080),
  MSN_PLATFORM_HTTP_HOST: z.string().default('0.0.0.0'),
  MSN_PLATFORM_GRPC_PORT: int(50071),
  MSN_PLATFORM_GRPC_HOST: z.string().default('0.0.0.0'),
  MSN_SHUTDOWN_DRAIN_MS: int(5000),

  MSN_DATABASE_URL: z.string().default('postgresql://msn:msn_dev_password@localhost:15432/msn'),
  MSN_DB_APP_ROLE: z.string().regex(/^[a-z_][a-z0-9_]*$/).default('aeip_app'),
  MSN_DB_POOL_MAX: int(10),

  MSN_NATS_ENABLED: bool(true),
  MSN_NATS_URL: z.string().default('nats://localhost:4222'),
  MSN_NATS_STREAM: z.string().default('MSN_EVENTS'),
  MSN_OUTBOX_INTERVAL_MS: int(1000),
  MSN_OUTBOX_BATCH: int(100),
  /** Publish attempts per outbox row before it is moved to events.outbox_dead_letters (the tenant's stream continues). */
  MSN_OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().positive().default(10),
  /** From this tier on the work-item submitter may not approve the AI-drafted spec / plan (segregation of duties); 'off' = never. */
  MSN_SPEC_APPROVAL_INDEPENDENT_FROM: z.enum(['T0', 'T1', 'T2', 'T3', 'T4', 'off']).default('T3'),
  /** Exponential backoff between attempts of one row: base·2^(n-1), capped. */
  MSN_OUTBOX_BACKOFF_BASE_MS: int(1000),
  MSN_OUTBOX_BACKOFF_MAX_MS: int(300_000),
  MSN_INBOX_SWEEP_INTERVAL_MS: int(60_000),
  /** Autopilot (console Autonomous mode, inbox/autopilot.ts): decide open Inbox items of autopilot work items in the inbox sweep. */
  MSN_AUTOPILOT_ENABLED: bool(true),
  /** Minimum age of an Inbox item before autopilot decides it (time for an assistant / human to answer with real context first). */
  MSN_AUTOPILOT_GRACE_SEC: int(45),
  MSN_AUTOPILOT_SANDBOX_GRACE_SEC: int(5), // SE0–SE1 approvals (in-sandbox tool calls): the agent waits inline
  /** Autopilot escalation decisions (retry/replan/…) per work item before it gives up (picks `cancel` when offered). */
  MSN_AUTOPILOT_MAX_RETRIES: int(3),
  /** Fast autopilot loop for SE0–SE1 approvals (in-sandbox tool calls the agent waits on inline); 0 = off. */
  MSN_AUTOPILOT_FAST_INTERVAL_MS: int(3000),
  /** In-session budget extensions (`budget.extend`) autopilot approves per task before leaving the next one to a human. */
  MSN_AUTOPILOT_MAX_BUDGET_EXTENSIONS: int(2),
  /** EvaluateGates waits this long for the in-flight change review of a task's workspace diff (G2/G4/GD evidence). */
  MSN_GATES_REVIEW_WAIT_MS: int(25_000),
  /** monitoring (src/monitoring): health poll of environments with a `healthUrl` (0 = off), probe timeout, RCA window, console link base in bug descriptions. */
  MSN_MONITORING_POLL_INTERVAL_MS: int(60_000),
  MSN_MONITORING_PROBE_TIMEOUT_MS: int(5000),
  MSN_MONITORING_RCA_WINDOW_HOURS: int(24),
  MSN_MONITORING_CONSOLE_URL: z.string().default(''),
  /** Autonomous incident recovery (src/monitoring/remediation.ts): sweep interval of gated auto-rollbacks + recovery verification (0 = off; per-environment opt-in, default off). */
  MSN_AUTO_REMEDIATION_INTERVAL_MS: int(60_000),
  /** AI proposals (msn.ai.v1.IntelligenceService): Monitoring Agent RCA hypotheses + Product Agent backlog decomposition. Empty address disables both. */
  MSN_INTELLIGENCE_AI_ADDR: z.string().default('localhost:50051'),
  MSN_MONITORING_AI_DEADLINE_MS: int(60_000),
  MSN_BACKLOG_AI_DEADLINE_MS: int(120_000),
  /** traceability (src/traceability): projector of domain events into the Knowledge Graph (0 = off) + knowledge RPC deadline. */
  MSN_TRACEABILITY_INTERVAL_MS: int(5000),
  MSN_TRACEABILITY_DEADLINE_MS: int(10_000),
  /** msn.ai.v1.KnowledgeService address; empty = MSN_INTELLIGENCE_AI_ADDR (same AI service process). */
  MSN_KNOWLEDGE_ADDR: z.string().default(''),
  /** change impact analysis (src/impact): per-seed KnowledgeService.Impact deadline (approvals fall back to the risk-tier heuristic) */
  MSN_IMPACT_DEADLINE_MS: int(3000),
  /** memory revalidation trigger (MemoryService.SourceChanged on spec / architecture / ADR approval): address (empty = MSN_INTELLIGENCE_AI_ADDR; `off` disables) + deadline. */
  MSN_MEMORY_ADDR: z.string().default(''),
  MSN_MEMORY_SOURCE_DEADLINE_MS: int(5000),

  MSN_PROTO_DIR: z.string().default(defaultProtoDir()),
  MSN_GUARD_ADDR: z.string().default('localhost:50091'),
  MSN_ORCHESTRATOR_ADDR: z.string().default('localhost:50101'),
  MSN_GRPC_CLIENT_DEADLINE_MS: int(2000),
  /** reviews: Code Review Agent (AI service, msn.review.v1) + Tool Gateway (GitHub PR read) addresses and deadline. */
  MSN_REVIEW_AI_ADDR: z.string().default('localhost:50051'),
  MSN_REVIEW_TOOL_GATEWAY_ADDR: z.string().default('localhost:50081'),
  MSN_REVIEW_DEADLINE_MS: int(120_000),
  /** Merge method of the work item result pull request (lifecycle merge gate, wil-merge-result) when the workflow names none. */
  MSN_RESULT_MERGE_METHOD: z.enum(['squash', 'merge', 'rebase']).default('squash'),
  /**
   * Live previews (reviews/live-preview.ts): the preview runner's internal API, its bearer token, the HMAC secret of
   * viewer access links (shared with the runner) and the wildcard preview domain. Unset URL ⇒ previews disabled.
   */
  MSN_PREVIEW_RUNNER_URL: unsetIfEmpty(z.string().url()),
  MSN_PREVIEW_API_TOKEN: unsetIfEmpty(z.string().min(24)),
  MSN_PREVIEW_ACCESS_SECRET: unsetIfEmpty(z.string().min(32)),
  MSN_PREVIEW_DOMAIN: unsetIfEmpty(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/)),
  /** path addresses on the console host, e.g. https://sdlc.example.dev/project → …/project/<project name>/ (no DNS / TLS setup) */
  MSN_PREVIEW_BASE_URL: unsetIfEmpty(z.string().url().regex(/^https?:\/\/[^/]+\/project$/, 'must end with /project')),
  MSN_PREVIEW_ACCESS_TTL_MIN: int(480),
  /** architecture: Architect Agent (AI service, msn.ai.v1.ArchitectureService) address and deadline. */
  MSN_ARCH_AI_ADDR: z.string().default('localhost:50051'),
  MSN_ARCH_AI_DEADLINE_MS: int(180_000), // real frontier models drafting ~8k tokens take 1–2 min
  /** harness-ops: harness-runner (HarnessAdminService + HarnessService control RPCs) address and per-call deadline. */
  MSN_HARNESS_ADDR: z.string().default('localhost:50061'),
  MSN_HARNESS_DEADLINE_MS: int(5000),
  /** harness-runner HTTP (metrics port: /v1/results, /v1/purge). Empty = http://<host of MSN_HARNESS_ADDR>:9464; `off` disables project file purge. */
  MSN_HARNESS_HTTP_URL: z.string().default(''),
  /** When set, inbound gRPC calls must carry `authorization: Bearer <token>` (mTLS is the production plan). Required in staging/prod. */
  MSN_GRPC_TOKEN: z.string().optional(),
  /** Outbound bearer for the Tool Gateway (it requires MSN_TOOL_GATEWAY_GRPC_TOKEN outside local/dev/test); sent by every tool-gateway client. */
  MSN_TOOL_GATEWAY_GRPC_TOKEN: z.string().min(1).optional(),

  MSN_BLOB_DRIVER: z.enum(['s3', 'fs']).default('s3'),
  MSN_BLOB_FS_ROOT: z.string().default('.data/blobs'),
  MSN_S3_ENDPOINT: z.string().url().default('http://localhost:58333'),
  MSN_S3_PUBLIC_ENDPOINT: z.string().url().optional(),
  MSN_S3_BUCKET: z.string().default('msn-evidence'),
  MSN_S3_REGION: z.string().default('us-east-1'),
  MSN_S3_ACCESS_KEY: z.string().default('msn'),
  MSN_S3_SECRET_KEY: z.string().default('msn_dev_password'),
  MSN_S3_OBJECT_LOCK: bool(false),
  MSN_S3_PRESIGN_TTL_SEC: int(900),
  /** audit export (src/events/audit-export.ts): sealed event-log segments → WORM bucket (0 = loop off; off in test). */
  MSN_AUDIT_EXPORT_INTERVAL_MS: int(3_600_000),
  MSN_AUDIT_EXPORT_SEAL_SEC: int(300),
  MSN_AUDIT_EXPORT_MAX_ENTRIES: int(5000),
  /** Dedicated (Object Lock) bucket for audit segments in production; empty = MSN_S3_BUCKET (keys under `audit/`). */
  MSN_AUDIT_EXPORT_BUCKET: z.string().default(''),
  MSN_AUDIT_EXPORT_FS_ROOT: z.string().default('.data/audit'),
  MSN_AUDIT_RETENTION_DAYS: int(2555),
  /** S3 Object Lock (COMPLIANCE) on audit segments; the bucket must support it (AWS S3, MinIO). SeaweedFS dev: false → retention as metadata. */
  MSN_AUDIT_OBJECT_LOCK: bool(false),

  MSN_OIDC_ISSUER: z.string().optional(),
  MSN_OIDC_JWKS_URI: z.string().optional(),
  MSN_OIDC_AUDIENCE: z.string().optional(),
  MSN_OIDC_TENANT_CLAIM: z.string().default('msn_tenant'),
  MSN_OIDC_ROLES_CLAIM: z.string().default('roles'),
  /** `token=tenant:principal:role1|role2,…` — refused outside local/dev/test. */
  MSN_AUTH_DEV_TOKENS: z.string().optional(),
  /** Service principal token (CI, orchestrator REST callers); tenant must be given via `x-msn-tenant`. */
  MSN_SERVICE_TOKEN: z.string().optional(),

  MSN_POLICY_TIMEOUT_MS: int(250),
  MSN_POLICY_GUARD_TIMEOUT_MS: int(1500),
}).superRefine((c, ctx) => {
  if (c.MSN_AUTH_DEV_TOKENS && !['local', 'dev', 'test'].includes(c.MSN_ENV)) {
    ctx.addIssue({ code: 'custom', path: ['MSN_AUTH_DEV_TOKENS'], message: 'dev tokens are only allowed when MSN_ENV is local/dev/test' });
  }
  if (['staging', 'prod'].includes(c.MSN_ENV) && !isStrongGrpcToken(c.MSN_GRPC_TOKEN)) {
    ctx.addIssue({ code: 'custom', path: ['MSN_GRPC_TOKEN'], message: 'a non-dev gRPC bearer token (≥ 16 chars) is required when MSN_ENV is staging/prod' });
  }
  if (c.MSN_PREVIEW_RUNNER_URL && (!c.MSN_PREVIEW_API_TOKEN || !c.MSN_PREVIEW_ACCESS_SECRET || !(c.MSN_PREVIEW_DOMAIN || c.MSN_PREVIEW_BASE_URL))) {
    ctx.addIssue({ code: 'custom', path: ['MSN_PREVIEW_RUNNER_URL'], message: 'MSN_PREVIEW_API_TOKEN, MSN_PREVIEW_ACCESS_SECRET and MSN_PREVIEW_BASE_URL or MSN_PREVIEW_DOMAIN are required with MSN_PREVIEW_RUNNER_URL' });
  }
  if (['staging', 'prod'].includes(c.MSN_ENV) && !isStrongGrpcToken(c.MSN_TOOL_GATEWAY_GRPC_TOKEN)) {
    ctx.addIssue({ code: 'custom', path: ['MSN_TOOL_GATEWAY_GRPC_TOKEN'], message: 'the Tool Gateway bearer token (non-dev, ≥ 16 chars) is required when MSN_ENV is staging/prod' });
  }
});

export type PlatformConfig = z.infer<typeof EnvSchema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): PlatformConfig {
  const r = EnvSchema.safeParse(env);
  if (!r.success) throw new Error(`invalid platform configuration: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return r.data;
}

/** Test helper: config with overrides (no process.env leakage). */
export function testConfig(over: Record<string, string> = {}): PlatformConfig {
  return loadConfig({ MSN_ENV: 'test', MSN_NATS_ENABLED: 'false', MSN_BLOB_DRIVER: 'fs', MSN_MEMORY_ADDR: 'off', ...over });
}
