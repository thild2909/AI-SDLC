/**
 * Context & Models console logic (pure, unit-tested): tabs, template editor model + client-side checks (the platform
 * and the Python model are authoritative; these only give immediate feedback), manifest summaries, health tones,
 * usage chart rows.
 */
import type { Tone } from './status';

export const CM_TABS = [
  { id: 'templates', label: 'Templates' },
  { id: 'inspection', label: 'Inspect a build' },
  { id: 'models', label: 'Models & routing' },
  { id: 'usage', label: 'Usage & cost' },
  { id: 'tools', label: 'Tools & MCP' },
] as const;
export type CmTab = typeof CM_TABS[number]['id'];
export const parseTab = (v: string | undefined): CmTab => (CM_TABS.some((t) => t.id === v) ? v as CmTab : 'templates');

export const SOURCE_LABELS: Record<string, string> = {
  requirement: 'Requirement / spec', architecture: 'Architecture (KG)', code: 'Code (code intel)', conventions: 'Conventions & rules',
  memory: 'Memory', failures: 'Past failures', docs: 'Docs & skills', tool_results: 'Tool results', system: 'System (policy + role)',
  knowledge: 'SDLC knowledge (by role)',
};
export const RANKINGS = ['score', 'recency', 'authority', 'position'] as const;
export const COMPRESSIONS = ['none', 'truncate', 'summarize', 'digest'] as const;

export interface EditorSource {
  source: string; enabled: boolean; required: boolean; priority: number; budget_share: number; min_score: number;
  ranking: string; compression: string; max_items?: number | null; max_tokens?: number | null; [k: string]: unknown;
}
export interface EditorTemplate {
  template_id: string; version: number; agent_role: string; task_type: string; title: string; system_share: number; reserve_share: number;
  token_budget: number; sources: EditorSource[]; [k: string]: unknown;
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
/** Share of the post-reserve budget in use (system + enabled sources). */
export const totalShare = (t: EditorTemplate) => r3(t.system_share + t.sources.filter((s) => s.enabled).reduce((a, s) => a + s.budget_share, 0));

/** Immediate editor feedback (subset of the authoritative rules). */
export function editorErrors(t: EditorTemplate): string[] {
  const errs: string[] = [];
  const total = totalShare(t);
  if (total > 1) errs.push(`Budget shares add up to ${Math.round(total * 100)}% (system + enabled sources must be ≤ 100%).`);
  const prios = t.sources.filter((s) => s.enabled).map((s) => s.priority);
  const dup = prios.filter((p, i) => prios.indexOf(p) !== i);
  if (dup.length) errs.push(`Priority ${[...new Set(dup)].join(', ')} is used by more than one enabled source.`);
  for (const s of t.sources) {
    if (s.enabled && s.budget_share <= 0) errs.push(`${SOURCE_LABELS[s.source] ?? s.source}: an enabled source needs a budget share above 0.`);
    if (!s.enabled && s.required) errs.push(`${SOURCE_LABELS[s.source] ?? s.source}: cannot be disabled and required.`);
    if (s.compression === 'digest' && s.source !== 'tool_results') errs.push(`${SOURCE_LABELS[s.source] ?? s.source}: digest compression is only for tool results.`);
  }
  const req = t.sources.find((s) => s.source === 'requirement');
  if (!req?.enabled || !req.required) errs.push('The requirement source must stay enabled and required.');
  return errs;
}

export function updateSource(t: EditorTemplate, source: string, patch: Partial<EditorSource>): EditorTemplate {
  return { ...t, sources: t.sources.map((s) => (s.source === source ? { ...s, ...patch, ...(patch.enabled === false ? { budget_share: 0 } : {}) } : s)) };
}

/** Tokens a share buys at the template's default budget (after the response reserve). */
export const shareTokens = (t: EditorTemplate, share: number) => Math.floor(t.token_budget * (1 - t.reserve_share) * share);

/** Dropped items grouped by reason (manifest view), largest first. */
export function droppedByReason(dropped: Array<{ reason: string; tokens: number }>): Array<{ reason: string; count: number; tokens: number }> {
  const m = new Map<string, { count: number; tokens: number }>();
  for (const d of dropped) { const x = m.get(d.reason) ?? { count: 0, tokens: 0 }; x.count += 1; x.tokens += d.tokens; m.set(d.reason, x); }
  return [...m.entries()].map(([reason, v]) => ({ reason, ...v })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

export const DROP_REASONS: Record<string, string> = {
  over_budget: 'Slot budget exhausted', source_budget: 'Source budget exhausted', abstention: 'Below min score / memory abstained',
  stale: 'Failed freshness rule', duplicate: 'Duplicate content', source_disabled: 'Source disabled by template', memory_type_excluded: 'Memory type not in template',
  max_items: 'Max items reached', provider_error: 'Provider error',
};

/** Budget utilisation rows (used / budget per source) for BarList. */
export function sourceRows(sources: Array<{ source: string; budget: number; used: number }>) {
  return sources.filter((s) => s.budget > 0 || s.used > 0).map((s) => ({ label: SOURCE_LABELS[s.source] ?? s.source, value: s.used, share: s.budget > 0 ? Math.min(1, s.used / s.budget) : 1 }));
}

export function healthTone(status: string | null | undefined): Tone {
  switch (status) {
    case 'healthy': case 'closed': return 'ok';
    case 'degraded': case 'half_open': case 'stale': return 'warn';
    case 'down': case 'open': case 'unhealthy': case 'missing': return 'bad';
    default: return 'muted';
  }
}

/** BarList rows from usage groups (cost share). */
export function spendRows(groups: Array<{ key: string; costUsd: number; share: number }>, limit = 8) {
  return groups.slice(0, limit).map((g) => ({ label: g.key, value: g.costUsd, share: g.share }));
}

export const formatTokens = (n: number | null | undefined) => (n == null ? '-' : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
export const formatMs = (n: number | null | undefined) => (n == null ? '-' : n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`);
export const pct = (v: number | null | undefined) => (v == null ? '-' : `${Math.round(v * 1000) / 10}%`);

/** Routing override text → object (admin JSON editor). */
export function parseOverride(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const v = JSON.parse(text || '{}') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'The override must be a JSON object.' };
    return { ok: true, value: v as Record<string, unknown> };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : 'invalid JSON' }; }
}
