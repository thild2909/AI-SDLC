/**
 * Agent model routing (Settings → AI providers): which model answers each routing tier.
 *
 * SDLC agents never use the Workspace assistant's model. The harness Model Router picks a tier per role
 * (harness-runner internal/router/router.go RoleBaseTier) and asks the model gateway for a Claude model name, which the
 * gateway aliases to a tier (`claude-opus-*` → msn-frontier, `claude-haiku-*` → msn-fast, other `claude-*` → msn-balanced)
 * and routes to the tier's model list. This page edits that list as a per-tenant routing override
 * (contextModels.models.requestChange → model gateway /admin/routing), keeping the rest of the override untouched.
 */

export interface TierInfo { id: string; label: string; roles: string; order: number }

/** Mirrors RoleBaseTier in harness-runner internal/router/router.go (display only). */
export const AGENT_TIERS: readonly TierInfo[] = [
  { id: 'msn-fast', label: 'Fast', order: 0, roles: 'docs, release; cheap retries' },
  { id: 'msn-balanced', label: 'Balanced', order: 1, roles: 'product, BA, planner, developer, frontend, backend, QA, DevOps, integration, estimator, Workspace sub-tasks' },
  { id: 'msn-frontier', label: 'Frontier', order: 2, roles: 'architect, security, reviewer, verifier, designer, database, monitoring, compliance, supervisor; large tasks and escalations' },
  { id: 'msn-local', label: 'Local', order: 3, roles: 'local / on-prem fallback' },
];

export const tierInfo = (id: string): TierInfo => AGENT_TIERS.find((t) => t.id === id) ?? { id, label: id.replace(/^msn-/, ''), roles: '', order: 99 };

/** Chat-mode tiers in display order (embedding tiers are not agent models). */
export function chatTiers(tiers: Record<string, { mode: string; models: string[] }>): Array<{ id: string; models: string[] }> {
  return Object.entries(tiers).filter(([, t]) => t.mode !== 'embedding')
    .map(([id, t]) => ({ id, models: t.models }))
    .sort((a, b) => tierInfo(a.id).order - tierInfo(b.id).order || a.id.localeCompare(b.id));
}

/**
 * Model names a tier may list: logical models of the usable chat deployments (deduplicated, sorted). A deployment without
 * a logical model is offered by its deployment ref (`provider/model`), the other name the gateway accepts in a tier.
 * Disabled providers and providers without credentials are left out (the gateway would reject or skip them).
 */
export function chatModels(deps: Array<{ id: string; model: string; logical_model: string | null; mode: string; enabled?: boolean; configured?: boolean }>): string[] {
  return [...new Set(deps.filter((d) => d.mode !== 'embedding' && d.enabled !== false && d.configured !== false).map((d) => d.logical_model ?? d.id))].sort();
}

/** Options for one tier: the usable models plus whatever the tier lists today (so the current choice always shows). */
export const tierOptions = (models: string[], current: string[]): string[] => [...new Set([...models, ...current])].sort();

/** Tier list from the form: primary first, then the fallback if different; empty entries dropped. */
export function tierList(primary: string, fallback: string): string[] {
  return [primary, fallback].filter((m, i, a) => m && a.indexOf(m) === i);
}

/**
 * New override document: the active override with `tiers` replaced by the edited tiers. Tiers whose list equals the base
 * policy are left out, so the override only records real changes (and "reset" is just picking the base list again).
 */
export function buildTierOverride(
  active: Record<string, unknown> | null | undefined,
  edited: Record<string, string[]>,
  base: Record<string, string[]>,
): Record<string, unknown> {
  const tiers: Record<string, string[]> = {};
  for (const [tier, list] of Object.entries(edited)) {
    if (!list.length) continue;
    const b = base[tier];
    if (b && b.length === list.length && b.every((m, i) => m === list[i])) continue;
    tiers[tier] = list;
  }
  return { ...(active ?? {}), tiers };
}

/** Short human summary of what changes, for the change request. */
export function describeTierChange(edited: Record<string, string[]>, current: Record<string, string[]>): string {
  const parts = Object.entries(edited)
    .filter(([t, l]) => l.join(',') !== (current[t] ?? []).join(','))
    .map(([t, l]) => `${tierInfo(t).label}: ${l.join(' → ')}`);
  return parts.length ? `Agent models · ${parts.join('; ')}`.slice(0, 300) : '';
}
