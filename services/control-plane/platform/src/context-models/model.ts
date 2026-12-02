/**
 * Context & Models — typed inputs and the context-template schema (docs/modules/context-models.md).
 *
 * `ContextTemplate` mirrors the Python model `msn_ai.context.templates.ContextTemplate` (single source of truth; the
 * committed JSON Schema is data/schema/context-template.schema.json). The platform validates with this zod mirror plus
 * `templateErrors` (same semantic rules) before persisting a tenant version; the AI service re-validates on load and
 * ignores invalid rows. Test fixtures in both languages keep the two in step.
 */
import { z } from 'zod';

export const AGENT_ROLES = ['product', 'ba', 'architect', 'planner', 'developer', 'qa', 'security', 'devops', 'reviewer', 'verifier', 'docs', 'release', 'orchestrator', 'designer', 'database', 'frontend', 'backend', 'monitoring', 'ai_engineer', 'integration', 'compliance', 'test_planner', 'estimator', 'supervisor'] as const;
export const SOURCES = ['requirement', 'architecture', 'code', 'conventions', 'memory', 'failures', 'docs', 'tool_results', 'knowledge'] as const;
export const KNOWLEDGE_DOMAINS = ['business', 'requirement', 'product', 'architecture', 'design', 'technical', 'codebase', 'data', 'testing', 'security', 'devops', 'operational'] as const;
export const MEMORY_DOMAINS = ['project', 'repository', 'architecture', 'decision', 'environment', 'task', 'failure', 'verification', 'organization', 'shared', 'learning', 'preference', 'strategic', 'security', 'negative', 'glossary'] as const;
export const LIFECYCLE = ['candidate', 'observed', 'validated', 'approved', 'superseded'] as const;
export type SourceName = typeof SOURCES[number];

export const Freshness = z.object({
  max_age_days: z.number().int().min(1).max(3650).nullable().optional(),
  max_turn_age: z.number().int().min(0).max(1000).nullable().optional(),
  exclude_statuses: z.array(z.enum(LIFECYCLE)).default([]),
  require_version: z.boolean().default(false),
}).strict();

export const SourceRule = z.object({
  source: z.enum(SOURCES),
  enabled: z.boolean().default(true),
  required: z.boolean().default(false),
  priority: z.number().int().min(1).max(100),
  budget_share: z.number().min(0).max(1),
  max_tokens: z.number().int().min(1).nullable().optional(),
  max_items: z.number().int().min(1).max(500).nullable().optional(),
  min_score: z.number().min(0).max(1).default(0),
  ranking: z.enum(['score', 'recency', 'authority', 'position']).default('score'),
  compression: z.enum(['none', 'truncate', 'summarize', 'digest']).default('truncate'),
  freshness: Freshness.default({}),
  memory_types: z.array(z.enum(MEMORY_DOMAINS)).default([]),
  knowledge_domains: z.array(z.enum(KNOWLEDGE_DOMAINS)).default([]),
  include_unapproved: z.boolean().default(false),
}).strict();
export type SourceRule = z.infer<typeof SourceRule>;

export const ContextTemplate = z.object({
  $schema: z.string().optional(),
  template_id: z.string().regex(/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/),
  version: z.number().int().min(1),
  agent_role: z.enum(AGENT_ROLES),
  task_type: z.string().regex(/^[a-z][a-z0-9_-]*$/).max(40),
  title: z.string().min(1).max(120),
  description: z.string().max(2000).default(''),
  profile: z.enum(['lean', 'standard', 'deep']).default('standard'),
  token_budget: z.number().int().min(1024).max(2_000_000),
  reserve_share: z.number().min(0.05).max(0.5),
  system_share: z.number().min(0.02).max(0.4),
  sources: z.array(SourceRule).min(1),
}).strict();
export type ContextTemplate = z.infer<typeof ContextTemplate>;

/** Semantic rules — identical to `template_errors` in msn_ai.context.templates. */
export function templateErrors(t: ContextTemplate): string[] {
  const errs: string[] = [];
  if (t.template_id !== `${t.agent_role}.${t.task_type}`) errs.push(`template_id must be '${t.agent_role}.${t.task_type}' (agent_role.task_type)`);
  const seen = new Set<string>(); const prios = new Set<number>();
  for (const r of t.sources) {
    if (seen.has(r.source)) errs.push(`source '${r.source}' is declared more than once`);
    seen.add(r.source);
    if (r.enabled) {
      if (prios.has(r.priority)) errs.push(`priority ${r.priority} is used by more than one enabled source (priorities must be unique)`);
      prios.add(r.priority);
      if (r.budget_share <= 0) errs.push(`enabled source '${r.source}' needs budget_share > 0`);
    } else if (r.required) errs.push(`source '${r.source}' cannot be both disabled and required`);
    if (r.memory_types.length && r.source !== 'memory' && r.source !== 'failures') errs.push(`memory_types is only allowed on the memory and failures sources (got '${r.source}')`);
    if ((r.knowledge_domains.length || r.include_unapproved) && r.source !== 'knowledge') errs.push(`knowledge_domains / include_unapproved are only allowed on the knowledge source (got '${r.source}')`);
    if (r.compression === 'digest' && r.source !== 'tool_results') errs.push(`compression 'digest' is only supported for tool_results (got '${r.source}')`);
    if (r.freshness.max_turn_age != null && r.source !== 'tool_results') errs.push(`freshness.max_turn_age only applies to tool_results (got '${r.source}')`);
    if ((r.freshness.max_age_days != null || r.freshness.exclude_statuses.length) && r.source !== 'memory' && r.source !== 'failures') {
      errs.push(`freshness.max_age_days / exclude_statuses only apply to memory and failures (got '${r.source}')`);
    }
  }
  const req = t.sources.find((s) => s.source === 'requirement');
  if (!req || !req.enabled || !req.required) errs.push('the requirement source (task contract + acceptance criteria) must be present, enabled and required');
  else if (req.compression !== 'none') errs.push("the requirement source cannot be compressed (compression must be 'none')");
  const mem = t.sources.find((s) => s.source === 'memory'); const fail = t.sources.find((s) => s.source === 'failures');
  if (mem && fail && mem.memory_types.some((d) => fail.memory_types.includes(d))) errs.push('memory and failures cannot claim the same memory_types');
  const total = t.system_share + t.sources.filter((s) => s.enabled).reduce((a, s) => a + s.budget_share, 0);
  if (total > 1 + 1e-9) errs.push(`system_share + enabled budget shares = ${total.toFixed(3)} > 1.0`);
  return errs;
}

/** zod + semantic validation; returns the normalised template (defaults filled, `$schema` dropped) or errors. */
export function validateTemplate(doc: unknown): { ok: true; template: ContextTemplate } | { ok: false; errors: string[] } {
  const r = ContextTemplate.safeParse(doc);
  if (!r.success) return { ok: false, errors: r.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`) };
  const { $schema: _s, ...t } = r.data;
  const errors = templateErrors(t);
  return errors.length ? { ok: false, errors } : { ok: true, template: t };
}

export interface TemplateChange { path: string; from: unknown; to: unknown }
/** Field-level diff of two templates (sources matched by name), for the version diff view. */
export function diffTemplates(a: ContextTemplate, b: ContextTemplate): TemplateChange[] {
  const out: TemplateChange[] = [];
  const top = ['title', 'description', 'profile', 'token_budget', 'reserve_share', 'system_share'] as const;
  for (const k of top) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push({ path: k, from: a[k], to: b[k] });
  const names = [...new Set([...a.sources.map((s) => s.source), ...b.sources.map((s) => s.source)])];
  for (const n of names) {
    const x = a.sources.find((s) => s.source === n); const y = b.sources.find((s) => s.source === n);
    if (!x || !y) { out.push({ path: `sources.${n}`, from: x ?? null, to: y ?? null }); continue; }
    for (const k of Object.keys({ ...x, ...y }) as Array<keyof SourceRule>) {
      if (JSON.stringify(x[k] ?? null) !== JSON.stringify(y[k] ?? null)) out.push({ path: `sources.${n}.${k}`, from: x[k] ?? null, to: y[k] ?? null });
    }
  }
  return out;
}

// ------------------------------------------------------------------ API inputs
const Id = z.string().min(1).max(200);
export const TemplateId = z.string().regex(/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/);
export const ListTemplatesInput = z.object({ role: z.enum(AGENT_ROLES).optional() }).default({});
export const CreateTemplateVersionInput = z.object({
  templateId: TemplateId, doc: z.record(z.unknown()), baseVersion: z.number().int().min(1).optional(), changeNote: z.string().max(500).default(''),
  activate: z.boolean().default(false),
});
export const ActivateTemplateInput = z.object({ templateId: TemplateId, version: z.number().int().min(1) });
export const DiffTemplatesInput = z.object({ templateId: TemplateId, from: z.number().int().min(1), to: z.number().int().min(1) });
export const ListManifestsInput = z.object({
  taskId: Id.optional(), runId: Id.optional(), kind: z.enum(['build', 'preview']).optional(), limit: z.number().int().min(1).max(200).default(50),
}).default({});
export const PreviewInput = z.object({
  taskId: Id, taskType: z.string().regex(/^[a-z][a-z0-9_-]*$/).optional(), draft: z.record(z.unknown()).optional(),
  tokenBudget: z.number().int().min(1024).max(2_000_000).optional(), persist: z.boolean().default(false),
});
export const RoutingChangeInput = z.object({
  environment: z.enum(['production', 'staging']), override: z.record(z.unknown()), summary: z.string().min(3).max(300),
});
export const UsageQuery = z.object({ days: z.number().int().min(1).max(90).default(14), projectId: Id.optional() }).default({});

// ------------------------------------------------------------------ provider credentials (binding contract, see docs)
export const PROVIDER_KINDS = ['anthropic', 'openai', 'deepseek', 'gemini', 'mistral', 'azure', 'bedrock', 'ollama', 'openrouter', 'groq', 'xai'] as const;
export const ProviderId = z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(64);
export const BedrockSecret = z.object({ accessKeyId: z.string().min(1).max(256), secretAccessKey: z.string().min(1).max(1024) }).strict();
export const SetCredentialInput = z.object({
  providerId: ProviderId, kind: z.enum(PROVIDER_KINDS), apiBase: z.string().url().max(500).optional(), region: z.string().min(1).max(64).optional(),
  enabled: z.boolean().optional(), secret: z.union([z.string().min(1).max(4096), BedrockSecret]).optional(),
}).superRefine((v, ctx) => {
  if (v.kind === 'azure' && !v.apiBase) ctx.addIssue({ code: 'custom', path: ['apiBase'], message: 'azure requires apiBase' });
  if (v.kind === 'bedrock') {
    if (!v.region) ctx.addIssue({ code: 'custom', path: ['region'], message: 'bedrock requires region' });
    if (!v.secret || typeof v.secret === 'string') ctx.addIssue({ code: 'custom', path: ['secret'], message: 'bedrock requires {accessKeyId, secretAccessKey}' });
  } else if (v.kind === 'ollama') {
    if (v.secret !== undefined) ctx.addIssue({ code: 'custom', path: ['secret'], message: 'ollama needs no secret' });
  } else if (typeof v.secret !== 'string') ctx.addIssue({ code: 'custom', path: ['secret'], message: `${v.kind} requires an API key string` });
});
export type SetCredentialInput = z.infer<typeof SetCredentialInput>;
export const ProviderRef = z.object({ providerId: ProviderId });

/** ProviderView — the binding contract of `contextModels.providers.*` (secrets are never returned). */
export interface ProviderView {
  providerId: string; kind: string; apiBase: string | null; region: string | null; enabled: boolean; hasCredential: boolean;
  credentialUpdatedAt: string | null; lastTest: { ok: boolean; detail: string; latencyMs: number; at: string } | null;
  pendingApproval: { inboxItemId: string } | null;
}
