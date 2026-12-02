/**
 * Pure release-management rules (deterministic, unit-tested): release state machine, promotion order, tier limits,
 * freeze windows, approvals required (2-person rule), readiness pre-checks, rollback plan, risk summary and the
 * mapping of production evidence kinds to evidence methods (G5 `smoke`, G6 `production_smoke`/`canary`/`telemetry`).
 */
import { TIER_PROFILES, compareRisk, type Gate, type GateResult, type RiskTier } from '../common/contracts.js';
import { taskGates } from '../evidence/gates.js';
import type { Artifact, EnvironmentRecord, FreezeWindow, ProductionEvidenceKind, Protection, ReleaseStatus, RollbackPlan } from './types.js';

// ------------------------------------------------------------------ release state machine
export const RELEASE_TRANSITIONS: Readonly<Record<ReleaseStatus, readonly ReleaseStatus[]>> = {
  draft: ['pending_approval', 'cancelled'],
  pending_approval: ['approved', 'rejected', 'cancelled', 'failed'],
  approved: ['deploying', 'cancelled', 'failed'],
  deploying: ['verifying', 'failed', 'rolled_back'],
  verifying: ['released', 'failed', 'rolled_back'],
  released: ['pending_approval', 'rolled_back'],          // promotion to the next stage / manual rollback
  failed: ['pending_approval', 'rolled_back'],            // resubmit / automatic rollback finished
  rolled_back: ['pending_approval'],
  rejected: ['pending_approval', 'cancelled'],
  cancelled: [],
};
export const canTransitionRelease = (from: ReleaseStatus, to: ReleaseStatus) => RELEASE_TRANSITIONS[from].includes(to);
/** Release statuses during which a run is in flight (no edit, no second submit). */
export const IN_FLIGHT: ReadonlySet<ReleaseStatus> = new Set(['pending_approval', 'approved', 'deploying', 'verifying']);
/** Statuses from which a release may be (re)submitted to an environment. */
export const SUBMITTABLE: ReadonlySet<ReleaseStatus> = new Set(['draft', 'released', 'failed', 'rolled_back', 'rejected']);
/** Work items that may be put into a release: release-approved (`releasing`, awaiting production proof) or `done`. */
export const RELEASABLE_WORK_ITEM_STATUSES: ReadonlySet<string> = new Set(['releasing', 'done']);

export const maxTier = (tiers: RiskTier[]): RiskTier => tiers.reduce<RiskTier>((a, b) => (compareRisk(a, b) >= 0 ? a : b), 'T0');
export const tierAtLeast = (t: RiskTier, min: RiskTier) => compareRisk(t, min) >= 0;

// ------------------------------------------------------------------ approvals (docs/03 §3.3: deploy prod = SE4, 2-person rule)
export const isProduction = (env: Pick<EnvironmentRecord, 'kind'>) => env.kind === 'production';
/** Production or a T3+ item ⇒ 2 distinct approvers; staging/custom with T2+ ⇒ 1; the environment can raise the floor. */
export function requiredApprovals(env: Pick<EnvironmentRecord, 'kind' | 'protection'>, tier: RiskTier): number {
  const rule = isProduction(env) || tierAtLeast(tier, 'T3') ? 2 : env.kind !== 'development' && tierAtLeast(tier, 'T2') ? 1 : 0;
  return Math.min(2, Math.max(rule, env.protection.requiredApprovers ?? 0));
}
export const deploySideEffect = (env: Pick<EnvironmentRecord, 'kind'>): 'SE3' | 'SE4' => (isProduction(env) ? 'SE4' : 'SE3');

// ------------------------------------------------------------------ freeze windows
const DAY = 86_400_000;
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
/** The [start, end) intervals of a window that can contain `at` (weekly windows: the occurrences of the day before / of). */
function intervals(w: FreezeWindow, at: Date): Array<[number, number]> {
  if (w.kind === 'once') return [[new Date(w.start).getTime(), new Date(w.end).getTime()]];
  const out: Array<[number, number]> = [];
  const midnight = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  const s = minutesOf(w.startTime); const e = minutesOf(w.endTime);
  for (const offset of [-1, 0]) {
    const dayStart = midnight + offset * DAY;
    if (!w.days.includes(new Date(dayStart).getUTCDay())) continue;
    const start = dayStart + s * 60_000;
    const end = e > s ? dayStart + e * 60_000 : dayStart + DAY + e * 60_000; // end ≤ start spans midnight
    out.push([start, end]);
  }
  return out;
}
/** Active freeze at `now`: the latest end of the chain of overlapping windows, with their reasons. */
export function freezeStatus(protection: Pick<Protection, 'freezeWindows'>, now: Date): { frozen: boolean; until?: Date; reasons: string[] } {
  let cursor = now.getTime(); let until = 0; const reasons: string[] = [];
  for (let guard = 0; guard < 32; guard++) {
    let extended = false;
    for (const w of protection.freezeWindows ?? []) {
      for (const [s, e] of intervals(w, new Date(cursor))) {
        if (s <= cursor && cursor < e && e > until) { until = e; extended = true; if (!reasons.includes(w.reason)) reasons.push(w.reason); }
      }
    }
    if (!extended) break;
    cursor = until; // a window starting exactly when this one ends continues the freeze
  }
  return until > now.getTime() ? { frozen: true, until: new Date(until), reasons } : { frozen: false, reasons: [] };
}

// ------------------------------------------------------------------ promotion path
/** The stage that must have released this release first: the active environment with the greatest position < target. */
export function previousStage(envs: Pick<EnvironmentRecord, 'environmentId' | 'position' | 'archivedAt' | 'name'>[], target: Pick<EnvironmentRecord, 'environmentId' | 'position'>) {
  return envs.filter((e) => !e.archivedAt && e.environmentId !== target.environmentId && e.position < target.position).sort((a, b) => b.position - a.position)[0];
}

// ------------------------------------------------------------------ readiness (pre-checks)
export interface ItemFacts {
  workItemId: string; title: string; tier: RiskTier; status: string;
  tasks: Array<{ taskId: string; status: string; role?: string; latestGates: Partial<Record<Gate, Pick<GateResult, 'status' | 'waiverApprovalId'>>> }>;
}
/** A work item passed its gates when every non-cancelled task completed with every tier task gate passed (or waived with an approval). */
export function itemReadiness(it: ItemFacts): { gatesPassed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!RELEASABLE_WORK_ITEM_STATUSES.has(it.status)) reasons.push(`work item ${it.workItemId} is ${it.status} (needs releasing or done)`);
  const tasks = it.tasks.filter((t) => t.status !== 'cancelled');
  if (!tasks.length) reasons.push(`work item ${it.workItemId} has no executed plan tasks`);
  for (const t of tasks) {
    if (t.status !== 'completed') { reasons.push(`task ${t.taskId} is ${t.status}`); continue; }
    for (const g of taskGates(it.tier, t.role)) {
      const r = t.latestGates[g];
      if (!r) reasons.push(`task ${t.taskId} gate ${g} not evaluated`);
      else if (r.status === 'waived' ? !r.waiverApprovalId : r.status !== 'passed') reasons.push(`task ${t.taskId} gate ${g} is ${r.status}`);
    }
  }
  return { gatesPassed: reasons.length === 0, reasons };
}

export interface PlanFacts {
  env: EnvironmentRecord; envs: EnvironmentRecord[]; items: ItemFacts[]; releaseTier: RiskTier;
  /** environment ids where this release is currently released (a succeeded deploy run, not rolled back) */
  releasedOn: Set<string>; now: Date;
}
export function readiness(p: PlanFacts): { ready: boolean; blockers: string[]; frozenUntil?: Date; freezeReasons: string[]; items: Array<ItemFacts & { gatesPassed: boolean; reasons: string[] }> } {
  const blockers: string[] = [];
  if (p.env.archivedAt) blockers.push(`environment ${p.env.name} is archived`);
  if (compareRisk(p.releaseTier, p.env.protection.maxTier) > 0) blockers.push(`release tier ${p.releaseTier} exceeds the ${p.env.name} limit ${p.env.protection.maxTier}`);
  const prev = previousStage(p.envs, p.env);
  if (prev && !p.releasedOn.has(prev.environmentId)) blockers.push(`promotion order: release it to ${prev.name} first`);
  const items = p.items.map((it) => ({ ...it, ...itemReadiness(it) }));
  for (const it of items) blockers.push(...it.reasons);
  const fz = freezeStatus(p.env.protection, p.now);
  return { ready: blockers.length === 0, blockers, ...(fz.until ? { frozenUntil: fz.until } : {}), freezeReasons: fz.reasons, items };
}

// ------------------------------------------------------------------ rollback plan
const UNDEPLOY_CAPABLE = (driver: string, cfg: Record<string, unknown>) => driver === 'noop' || (driver === 'local-process' && Array.isArray(cfg.undeployCommand) && cfg.undeployCommand.length > 0);
export function rollbackPlan(env: Pick<EnvironmentRecord, 'name' | 'driver' | 'targetConfig'>, previous: { releaseId: string; version: string; artifacts: Artifact[]; deploymentId?: string } | null): RollbackPlan {
  const health = typeof env.targetConfig.healthUrl === 'string' ? env.targetConfig.healthUrl : 'the driver health check';
  if (previous) {
    return {
      strategy: 'redeploy_previous', toReleaseId: previous.releaseId, toVersion: previous.version, artifacts: previous.artifacts, ...(previous.deploymentId ? { previousDeploymentId: previous.deploymentId } : {}),
      steps: [`${env.driver}: redeploy version ${previous.version} on ${env.name}${previous.artifacts.length ? ` (${previous.artifacts.map((a) => `${a.name}@${a.digest.slice(0, 19)}`).join(', ')})` : ''}`, `health-check ${health}`, `mark ${previous.version} as the current release of ${env.name}`],
    };
  }
  if (UNDEPLOY_CAPABLE(env.driver, env.targetConfig)) return { strategy: 'undeploy', artifacts: [], steps: [`${env.driver}: undeploy from ${env.name} (no previous release)`, `mark ${env.name} as empty`] };
  return { strategy: 'none', artifacts: [], steps: [`no previous release on ${env.name} and the ${env.driver} target has no undeploy command: manual recovery required`] };
}

// ------------------------------------------------------------------ evidence mapping (G5 / G6)
/**
 * Production evidence → evidence method + binding role. Only production runs produce P4 methods that count for G6;
 * non-production smoke is release-readiness (`smoke`, G5); non-production canary/telemetry are supporting only
 * (they must never satisfy G6).
 */
export function evidenceMethod(kind: ProductionEvidenceKind, production: boolean): { method: string; role: 'proof' | 'supporting'; authority: 'our_run' | 'telemetry' } {
  if (kind === 'smoke') return { method: production ? 'production_smoke' : 'smoke', role: 'proof', authority: 'our_run' };
  if (production) return { method: kind, role: 'proof', authority: 'telemetry' };
  return { method: `preprod_${kind}`, role: 'supporting', authority: 'telemetry' };
}
/** Work-item release gates (mirror of the orchestrator's domain.ReleaseGates): G5 when the tier requires it, G6 always. */
export const releaseGates = (tier: RiskTier): Gate[] => [...(TIER_PROFILES[tier].requiredGates.includes('G5') ? (['G5'] as Gate[]) : []), 'G6'];

// ------------------------------------------------------------------ risk summary (approval package)
export interface RiskSummary {
  version: string; environment: string; production: boolean; maxTier: RiskTier; tierCounts: Partial<Record<RiskTier, number>>; workItems: Array<{ id: string; title: string; tier: RiskTier }>;
  requiredApprovals: number; sideEffectClass: 'SE3' | 'SE4'; blastRadius: 'low' | 'medium' | 'high'; previousVersion: string | null; rollbackStrategy: RollbackPlan['strategy'];
  artifacts: Artifact[]; freeze: { frozen: boolean; until: string | null; reasons: string[] }; notes: string[];
}
export function riskSummary(p: { version: string; env: EnvironmentRecord; items: Array<{ workItemId: string; title: string; tier: RiskTier }>; maxTier: RiskTier; required: number; plan: RollbackPlan; artifacts: Artifact[]; now: Date }): RiskSummary {
  const prod = isProduction(p.env);
  const tierCounts: Partial<Record<RiskTier, number>> = {};
  for (const it of p.items) tierCounts[it.tier] = (tierCounts[it.tier] ?? 0) + 1;
  const blastRadius = prod ? (tierAtLeast(p.maxTier, 'T3') ? 'high' : 'medium') : tierAtLeast(p.maxTier, 'T3') ? 'medium' : 'low';
  const fz = freezeStatus(p.env.protection, p.now);
  const notes: string[] = [];
  if (p.plan.strategy === 'none') notes.push('no automatic rollback possible');
  if (tierAtLeast(p.maxTier, 'T3')) notes.push(`${p.maxTier} work items: production evidence (smoke, canary, telemetry) is required before they are done (G6)`);
  if (fz.frozen) notes.push(`freeze window active until ${fz.until!.toISOString()}: deployment waits`);
  return {
    version: p.version, environment: p.env.name, production: prod, maxTier: p.maxTier, tierCounts, workItems: p.items.map((i) => ({ id: i.workItemId, title: i.title, tier: i.tier })),
    requiredApprovals: p.required, sideEffectClass: deploySideEffect(p.env), blastRadius, previousVersion: p.plan.toVersion ?? null, rollbackStrategy: p.plan.strategy,
    artifacts: p.artifacts, freeze: { frozen: fz.frozen, until: fz.until?.toISOString() ?? null, reasons: fz.reasons }, notes,
  };
}

/** Strips control characters from untrusted log output (it is displayed as data, never interpreted). */
export const sanitizeLogLine = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, 4000);
