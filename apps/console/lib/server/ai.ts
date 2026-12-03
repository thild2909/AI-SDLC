/**
 * Typed client for the Python AI service admin API: memory (docs/07, docs/08 §9 `/v1/memory*`) and skills / agent roles.
 * Calls go to the AI service HTTP API (`MSN_AI_URL`); every call
 * resolves to a `not_connected` / `not_configured` state unless `MSN_AI_URL` is set AND `<MSN_AI_URL>/healthz` answers.
 * Memory content is untrusted data: callers render it as text only.
 */
import { readEnv } from '../env';
import { bearer } from './session';

export const MEMORY_FORMS = ['working', 'episodic', 'semantic', 'procedural', 'decision'] as const;
export const MEMORY_STATUSES = ['candidate', 'observed', 'validated', 'approved', 'superseded', 'rejected', 'retired'] as const;
export interface MemorySummary {
  memoryId: string; version: number; subject: string; domain: string; form: (typeof MEMORY_FORMS)[number] | string;
  lifecycleStatus: (typeof MEMORY_STATUSES)[number] | string; trustLevel: string; scope: string; projectId: string | null;
  validFrom: string; validUntil: string | null; usage: { injected: number; helpful: number; wrong: number } | null;
}
export interface MemorySearchQuery { q?: string; domain?: string; status?: string; projectId?: string; limit?: number }
export interface MemoryMetrics { precisionAtK: number | null; accuracy: number | null; staleness: number | null; utility: number | null; isolationViolations: number | null }

export type AiConnection =
  | { state: 'not_configured'; reason: string }
  | { state: 'not_connected'; url: string; reason: string }
  | { state: 'connected'; url: string };

export class AiNotConnectedError extends Error {
  constructor(readonly connection: Exclude<AiConnection, { state: 'connected' }>) { super(`AI service ${connection.state}: ${connection.reason}`); }
}

export async function aiConnection(timeoutMs = 1500): Promise<AiConnection> {
  const url = readEnv().MSN_AI_URL;
  if (!url) return { state: 'not_configured', reason: 'MSN_AI_URL is not set' };
  try {
    const r = await fetch(`${url}/healthz`, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? { state: 'connected', url } : { state: 'not_connected', url, reason: `healthz answered HTTP ${r.status}` };
  } catch (e) {
    return { state: 'not_connected', url, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** Non-2xx answer of the AI service; `detail` is its problem+json detail (safe to show: it never carries secrets). */
export class AiHttpError extends Error {
  constructor(readonly status: number, readonly detail: string, path: string) { super(`AI service ${path}: HTTP ${status}${detail ? `: ${detail}` : ''}`); }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const c = await aiConnection();
  if (c.state !== 'connected') throw new AiNotConnectedError(c);
  const auth = await bearer();
  const r = await fetch(`${c.url}${path}`, { ...init, cache: 'no-store', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}), ...(init.headers ?? {}) }, signal: AbortSignal.timeout(readEnv().MSN_UPSTREAM_TIMEOUT_MS) });
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { detail?: unknown } | null;
    const detail = typeof j?.detail === 'string' ? j.detail : Array.isArray(j?.detail) ? 'invalid request' : '';
    throw new AiHttpError(r.status, detail, path);
  }
  return (await r.json()) as T;
}

const qs = (q: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

/** Memory admin operations (stubbed transport; shapes follow docs/08 §9). */
export const memoryApi = {
  search: (q: MemorySearchQuery) => call<{ items: MemorySummary[]; nextCursor: string | null }>(`/v1/memory${qs({ q: q.q, domain: q.domain, status: q.status, projectId: q.projectId, limit: q.limit })}`),
  explain: (memoryId: string) => call<{ memory: MemorySummary & { text: string }; provenance: unknown[]; transitions: unknown[] }>(`/v1/memory/${encodeURIComponent(memoryId)}:explain`),
  transition: (memoryId: string, to: string, reason: string) => call<MemorySummary>(`/v1/memory/${encodeURIComponent(memoryId)}:transition`, { method: 'POST', body: JSON.stringify({ to, reason }) }),
  forget: (ids: string[], reason: 'erasure' | 'rejection' | 'expiry') => call<{ forgotten: number }>('/v1/memory:forget', { method: 'POST', body: JSON.stringify({ ids, reason, hard: reason === 'erasure' }) }),
  metrics: () => call<MemoryMetrics>('/v1/memory/metrics'),
};

// ============================================================================ skills & agent roles
// AI service `/v1/skills*`, `/v1/agents/roles*` (services/intelligence/ai msn_ai.agents.skills). RBAC is enforced by the
// AI service from the caller's token: reads member+, author/bind lead|admin, activate/deprecate admin|approver.
export const AGENT_ROLES = ['product', 'ba', 'architect', 'planner', 'developer', 'qa', 'security', 'devops', 'reviewer', 'verifier', 'docs', 'release', 'designer', 'database', 'frontend', 'backend', 'monitoring', 'ai_engineer', 'integration', 'compliance', 'test_planner', 'estimator', 'supervisor'] as const;
export type AgentRoleId = (typeof AGENT_ROLES)[number];
export type SkillStatus = 'draft' | 'active' | 'deprecated';

export interface SkillVersion {
  skillId: string; version: string; title: string; summary: string; body: string; keywords: string[]; paths: string[];
  status: SkillStatus; source: 'builtin' | 'tenant'; changeNote: string; createdBy: string; createdAt: string;
  activatedBy: string | null; activatedAt: string | null;
}
export interface SkillView { skillId: string; effective: SkillVersion | null; builtin: SkillVersion | null; versions: SkillVersion[]; roles: AgentRoleId[]; defaultRoles: AgentRoleId[] }
export interface SkillProposal { skillId: string; version: string; description: string; status: string; gitRef: string; createdAt: string }
export interface RoleSkills {
  role: AgentRoleId; description: string; defaultSkills: string[]; skills: string[]; added: string[]; removed: string[];
  bindingVersion: number; updatedBy: string | null; updatedAt: string | null;
  version: string; modelTierHint: string; sideEffectCeiling: string; sandboxProfile: string; hooksProfile: string; outputSchema: string;
  canWrite: boolean; allowedCapabilities: string[]; deniedCapabilities: string[];
}
export interface RoleSkillBinding { role: AgentRoleId; version: number; add: string[]; remove: string[]; updatedBy: string; updatedAt: string }
export interface NewSkillInput { skillId: string; version?: string; title: string; summary: string; body?: string; keywords?: string[]; paths?: string[]; changeNote?: string }

const enc = encodeURIComponent;
export const skillsApi = {
  catalog: () => call<{ items: SkillView[]; proposals: SkillProposal[] }>('/v1/skills'),
  get: (skillId: string) => call<SkillView>(`/v1/skills/item${qs({ skillId })}`),
  create: (input: NewSkillInput) => call<SkillVersion>('/v1/skills', { method: 'POST', body: JSON.stringify(input) }),
  activate: (skillId: string, version: string) => call<SkillVersion>('/v1/skills:activate', { method: 'POST', body: JSON.stringify({ skillId, version }) }),
  deprecate: (skillId: string, version: string) => call<SkillVersion>('/v1/skills:deprecate', { method: 'POST', body: JSON.stringify({ skillId, version }) }),
  roles: () => call<{ items: RoleSkills[] }>('/v1/agents/roles'),
  setRoleSkills: (role: AgentRoleId, skills: string[], expectedVersion?: number) => call<RoleSkills>(`/v1/agents/roles/${enc(role)}/skills`, { method: 'PUT', body: JSON.stringify({ skills, ...(expectedVersion !== undefined ? { expectedVersion } : {}) }) }),
  resetRoleSkills: (role: AgentRoleId) => call<RoleSkills>(`/v1/agents/roles/${enc(role)}/skills:reset`, { method: 'POST' }),
  history: (role: AgentRoleId) => call<{ items: RoleSkillBinding[] }>(`/v1/agents/roles/${enc(role)}/skills/history`),
  prompt: (role: AgentRoleId) => call<{ role: AgentRoleId; skills: string[]; prompt: string }>(`/v1/agents/roles/${enc(role)}/prompt`),
};
// ============================================================================ plugin marketplaces + skill usage
// AI service `/v1/marketplaces*`, `/v1/skills/usage` (msn_ai.agents.marketplace): GitHub repositories in the Claude Code
// plugin layout, scanned + scored; skills import as drafts, connectors are created as platform integrations by the console.
export interface Criterion { id: string; label: string; points: number; max: number; detail: string }
export interface MarketplaceView {
  marketplaceId: string; sourceUrl: string; ref: string; name: string; description: string; layout: string; status: 'ok' | 'error'; error: string | null;
  commitSha: string | null; repoMeta: { stars?: number; forks?: number; pushedAt?: string | null; archived?: boolean; license?: string | null; fullName?: string; topics?: string[] };
  score: number; criteria: Criterion[]; addedBy: string; addedAt: string; syncedAt: string | null; skills: number; connectors: number; imported: number;
}
export interface MarketplaceItemView {
  marketplaceId: string; itemId: string; kind: 'skill' | 'connector'; plugin: string; name: string; description: string; path: string; contentSha: string;
  connector: { serverName: string; url: string; transport: string } | null; importable: boolean; score: number; criteria: Criterion[]; findings: string[];
  importedAs: string | null; importedSha: string | null; importedBy: string | null; importedAt: string | null; updateAvailable: boolean; bodyChars: number; preview: string;
}
export interface SkillUsageView { skillId: string; uses: number; agentUses: number; assistantUses: number; lastUsedAt: string | null; roles: Record<string, number> }

export const marketplaceApi = {
  list: () => call<{ items: MarketplaceView[] }>('/v1/marketplaces'),
  add: (url: string, ref?: string) => call<MarketplaceView>('/v1/marketplaces', { method: 'POST', body: JSON.stringify({ url, ...(ref ? { ref } : {}) }) }),
  sync: (marketplaceId: string) => call<MarketplaceView>('/v1/marketplaces:sync', { method: 'POST', body: JSON.stringify({ marketplaceId }) }),
  remove: (marketplaceId: string) => call<{ removed: string }>('/v1/marketplaces:remove', { method: 'POST', body: JSON.stringify({ marketplaceId }) }),
  items: (q: { marketplaceId?: string; kind?: 'skill' | 'connector' } = {}) => call<{ items: MarketplaceItemView[] }>(`/v1/marketplaces/items${qs(q)}`),
  importSkill: (marketplaceId: string, itemId: string, skillId?: string) => call<SkillVersion>('/v1/marketplaces:import', { method: 'POST', body: JSON.stringify({ marketplaceId, itemId, ...(skillId ? { skillId } : {}) }) }),
  markImported: (marketplaceId: string, itemId: string, integrationId: string) => call<MarketplaceItemView>('/v1/marketplaces:imported', { method: 'POST', body: JSON.stringify({ marketplaceId, itemId, integrationId }) }),
  uninstall: (marketplaceId: string, itemId: string) => call<MarketplaceItemView>('/v1/marketplaces:uninstall', { method: 'POST', body: JSON.stringify({ marketplaceId, itemId }) }),
  forgetConnector: (integrationId: string) => call<{ cleared: number }>('/v1/marketplaces:forgetConnector', { method: 'POST', body: JSON.stringify({ integrationId }) }),
  usage: (days = 30) => call<{ days: number; items: SkillUsageView[] }>(`/v1/skills/usage${qs({ days })}`),
  recordUsage: (skills: string[]) => call<{ recorded: string[] }>('/v1/skills/usage', { method: 'POST', body: JSON.stringify({ skills, source: 'assistant' }) }),
};

export const isAgentRole = (r: string): r is AgentRoleId => (AGENT_ROLES as readonly string[]).includes(r);
