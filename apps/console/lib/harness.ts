/**
 * Console "Harness" view logic (pure, no React): loop phases, budget meters, operator-action availability, live-event
 * buffering, budget-change preview. Types come from the platform's tRPC router (type-only import).
 * RBAC here only hides controls; the platform enforces every action (lead|admin) and the harness re-checks state.
 */
import type { RouterInputs, RouterOutputs } from './trpc/types';
import { can } from './permissions';
import type { Tone } from './status';

export type HarnessSessionPage = RouterOutputs['harness']['sessions']['list'];
export type HarnessSummary = HarnessSessionPage['items'][number];
export type HarnessSession = RouterOutputs['harness']['sessions']['get'];
export type HarnessStep = HarnessSession['steps'][number];
export type HarnessToolCall = HarnessStep['toolCalls'][number];
export type HarnessCheckpoint = HarnessSession['checkpoints'][number];
export type HarnessBudgetDim = HarnessSession['budget'][number];
export type HarnessOperator = HarnessSession['operator'];
export type HarnessEventsPage = RouterOutputs['harness']['sessions']['events'];
export type HarnessLiveEvent = HarnessEventsPage['items'][number];
export type RunnerHealth = RouterOutputs['harness']['runner'];
export type PolicyMatrix = RouterOutputs['harness']['policyMatrix'];
export type ApprovalPoints = RouterOutputs['harness']['approvalPoints'];
export type BudgetView = RouterOutputs['harness']['budgets']['get'];
export type BudgetList = RouterOutputs['harness']['budgets']['list'];
export type SetBudgetInput = RouterInputs['harness']['budgets']['set'];

// ---------------------------------------------------------------- RBAC hint
/** Operator actions (pause / resume / cancel / steer / resume request / budget change) need lead or admin. */
export const canOperate = (s: { roles: string[] } | null | undefined) => can(s, 'harness.operate');

// ---------------------------------------------------------------- loop phases
export const LOOP_PHASES = ['observe', 'reason', 'act', 'verify', 'attribute', 'recover'] as const;
export type LoopPhase = (typeof LOOP_PHASES)[number];
export const PHASE_LABEL: Record<string, string> = {
  idle: 'Idle (queued / provisioning)', observe: 'Observe', reason: 'Reason', act: 'Act', verify: 'Verify', attribute: 'Attribute', recover: 'Recover', done: 'Done',
};
/** Index of the phase in the loop (−1 for idle/done/unknown). */
export const phaseIndex = (p: string | null | undefined) => LOOP_PHASES.indexOf((p ?? '') as LoopPhase);
export const phaseLabel = (p: string | null | undefined) => PHASE_LABEL[p ?? ''] ?? (p || '-');

export const SESSION_STATES = ['queued', 'provisioning', 'running', 'pausing', 'paused', 'ready_for_verification', 'escalated', 'refused', 'failed', 'cancelled'] as const;
export const ACTIVE_STATES: ReadonlySet<string> = new Set(['queued', 'provisioning', 'running', 'pausing']);
export const TERMINAL_STATES: ReadonlySet<string> = new Set(['ready_for_verification', 'refused', 'failed', 'cancelled']);
export const STATE_FILTERS = {
  active: ['queued', 'provisioning', 'running', 'pausing'], waiting: ['paused', 'escalated'], ended: ['ready_for_verification', 'refused', 'failed', 'cancelled'],
} as const;
export type StateFilter = keyof typeof STATE_FILTERS | 'all';
export const statesFor = (f: StateFilter): string[] | undefined => (f === 'all' ? undefined : [...STATE_FILTERS[f]]);

/** Harness state → badge status vocabulary of lib/status (ready_for_verification is NOT "completed": gates decide). */
export function stateBadge(state: string): string {
  switch (state) {
    case 'ready_for_verification': return 'verifying';
    case 'refused': return 'blocked';
    case 'pausing': return 'paused';
    case 'provisioning': case 'queued': return 'pending';
    default: return state;
  }
}

// ---------------------------------------------------------------- budget meters
export const DIM_LABEL: Record<string, string> = { tokens: 'Tokens', usd: 'Cost (USD)', wall_clock_sec: 'Time (s)', tool_calls: 'Tool calls', steps: 'Steps (turns)', repair_loops: 'Repair loops' };
export function formatDim(name: string, v: number): string {
  if (name === 'usd') return `$${v.toFixed(v >= 100 ? 0 : 2)}`;
  if (name === 'wall_clock_sec') return v >= 3600 ? `${Math.floor(v / 3600)}h ${Math.round((v % 3600) / 60)}m` : v >= 60 ? `${Math.floor(v / 60)}m ${Math.round(v % 60)}s` : `${Math.round(v)}s`;
  return Math.round(v).toLocaleString('en');
}
export interface Meter { name: string; label: string; used: string; limit: string; pct: number; barPct: number; tone: Tone; status: string }
export function meter(d: Pick<HarnessBudgetDim, 'name' | 'used' | 'limit' | 'pct' | 'status'>): Meter {
  const pct = d.limit > 0 ? (d.used / d.limit) * 100 : 0;
  const tone: Tone = d.status === 'exhausted' ? 'bad' : d.status === 'ask' ? 'warn' : d.status === 'unlimited' ? 'muted' : 'ok';
  return { name: d.name, label: DIM_LABEL[d.name] ?? d.name, used: formatDim(d.name, d.used), limit: d.limit > 0 ? formatDim(d.name, d.limit) : 'unlimited', pct: Math.round(pct), barPct: Math.min(100, Math.max(0, pct)), tone, status: d.status };
}

// ---------------------------------------------------------------- operator actions
export type OperatorAction = 'pause' | 'resume' | 'cancel' | 'steer' | 'resume_request';
export interface ActionState { enabled: boolean; reason: string | null }
/** Which controls are usable: role first, then the session state computed by the platform. */
export function actionStates(op: HarnessOperator, operator: boolean): Record<OperatorAction, ActionState> {
  const role = operator ? null : 'requires the lead or admin role';
  const st = (ok: boolean, why: string | null): ActionState => ({ enabled: !role && ok, reason: role ?? (ok ? null : why) });
  return {
    steer: st(op.canSteer, 'the session has ended'),
    pause: st(op.canPause, op.terminal ? 'the session has ended' : 'the session is already paused'),
    cancel: st(op.canCancel, 'the session has ended'),
    resume: st(op.canResume, op.resumeBlockedReason),
    resume_request: st(op.canRequestResume && !op.pendingResumeRequest, op.pendingResumeRequest ? 'a resume request is already pending' : op.terminal ? 'the session has ended' : 'no resumable checkpoint (only the latest checkpoint of a paused / escalated session)'),
  };
}
export const ACTION_COPY: Record<OperatorAction, { title: string; confirm: string; danger: boolean; needsReason: boolean }> = {
  pause: { title: 'Pause session', confirm: 'The agent stops at the next turn boundary and a pause checkpoint is written. The task lease holder decides when it resumes.', danger: false, needsReason: true },
  resume: { title: 'Resume session', confirm: 'Resumes from the latest checkpoint under the task\'s current live lease token. Journaled tool results are replayed; side effects never run twice.', danger: false, needsReason: true },
  cancel: { title: 'Cancel session', confirm: 'Cancels the session and destroys its sandbox. This cannot be undone; the orchestrator decides what happens to the task.', danger: true, needsReason: true },
  steer: { title: 'Steer agent', confirm: 'The message is delivered to the agent at its next turn and recorded as a steering intervention.', danger: false, needsReason: false },
  resume_request: { title: 'Request resume from checkpoint', confirm: 'Records a resume request for this checkpoint. Nothing runs now: the next resume by the lease holder honours it, in a freshly attested sandbox.', danger: false, needsReason: true },
};

// ---------------------------------------------------------------- tool calls / verdicts
export function verdictTone(v: string | null | undefined): Tone {
  switch (v) {
    case 'allow': return 'ok';
    case 'deny': return 'bad';
    case 'ask': return 'warn';
    case 'transform': return 'info';
    default: return 'muted';
  }
}
export function callTone(c: Pick<HarnessToolCall, 'status'>): Tone {
  return c.status === 'ok' ? 'ok' : c.status === 'denied' || c.status === 'error' ? 'bad' : c.status === 'pending' ? 'warn' : 'muted';
}
export const formatMs = (ms: number) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}m` : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.max(0, Math.round(ms))}ms`);

export interface StepStats { calls: number; denied: number; errors: number; pending: number; sideEffects: number }
export function stepStats(s: Pick<HarnessStep, 'toolCalls'>): StepStats {
  const st: StepStats = { calls: s.toolCalls.length, denied: 0, errors: 0, pending: 0, sideEffects: 0 };
  for (const c of s.toolCalls) {
    if (c.status === 'denied') st.denied++;
    else if (c.status === 'error') st.errors++;
    else if (c.status === 'pending') st.pending++;
    if (c.sideEffect) st.sideEffects++;
  }
  return st;
}
/** Phases a step went through (ordered by the loop), from its events and tool calls. */
export function stepPhases(s: Pick<HarnessStep, 'events' | 'toolCalls'>): LoopPhase[] {
  const seen = new Set<string>(s.events.map((e) => e.phase));
  if (s.toolCalls.length) seen.add('act');
  return LOOP_PHASES.filter((p) => seen.has(p));
}

// ---------------------------------------------------------------- live events
export const LIVE_MAX = 300;
/** Append by cursor (dedup, ordered, bounded). */
export function mergeLive(buf: readonly HarnessLiveEvent[], add: readonly HarnessLiveEvent[], max = LIVE_MAX): HarnessLiveEvent[] {
  const last = buf.length ? buf[buf.length - 1]!.cursor : 0;
  const out = [...buf, ...add.filter((e) => e.cursor > last)].sort((a, b) => a.cursor - b.cursor);
  return out.length > max ? out.slice(out.length - max) : out;
}
/** Events that change what the detail view shows (refetch the session read model). */
const STRUCTURAL = /^(state|checkpoint\.created|tool\.|completion\.|failure\.attributed|entropy\.reported|harness\.|resume\.|sandbox|budget\.|steer\.received)/;
export const isStructural = (type: string) => STRUCTURAL.test(type);
export function liveSummary(e: Pick<HarnessLiveEvent, 'type' | 'data'>): string {
  const d = e.data ?? {};
  const g = (k: string) => (typeof d[k] === 'string' || typeof d[k] === 'number' || typeof d[k] === 'boolean' ? String(d[k]) : undefined);
  switch (e.type) {
    case 'state': return `state → ${g('state') ?? '?'}`;
    case 'turn.started': return `turn ${Number(g('turn') ?? 0) + 1} started`;
    case 'tool.completed': case 'tool.denied': case 'tool.failed': return `${g('capability') ?? 'tool'}${g('reason') ? `: ${g('reason')}` : ''}`;
    case 'checkpoint.created': return `${g('kind') ?? ''} checkpoint ${g('checkpoint_id') ?? ''}`.trim();
    case 'failure.attributed': return `${g('class') ?? '?'} (confidence ${g('confidence') ?? '?'})`;
    case 'budget.threshold_reached': return `${g('dimension') ?? ''} at ${g('pct') ?? '?'}%`;
    case 'harness.outcome': return `${(g('outcome') ?? '').replace(/^OUTCOME_/, '').toLowerCase()}${g('reason') ? `: ${g('reason')}` : ''}`;
    case 'sandbox': return `sandbox ${g('sandbox_id') ?? ''} (${g('isolation') ?? '?'}) attested ${(g('attestation_digest') ?? '').slice(0, 12)}…`;
    default: {
      if (e.type.startsWith('executor.')) return [g('capability'), g('call_id')].filter(Boolean).join(' ') || e.type.slice(9);
      return Object.keys(d).slice(0, 3).map((k) => `${k}=${g(k) ?? '…'}`).join(' ');
    }
  }
}

// ---------------------------------------------------------------- budgets
export const BUDGET_FIELDS = [
  { key: 'tokens', label: 'Tokens', step: 1000 }, { key: 'usd', label: 'Cost (USD)', step: 0.5 }, { key: 'wallClockSec', label: 'Wall clock (s)', step: 60 }, { key: 'toolCalls', label: 'Tool calls', step: 1 },
] as const;
export type BudgetKey = (typeof BUDGET_FIELDS)[number]['key'];
export interface BudgetPreview { changed: BudgetKey[]; aboveDefault: BudgetKey[]; lowered: BudgetKey[]; needsApproval: boolean; invalid: string | null }
/** Mirrors the platform rule: any dimension above the risk-tier default ⇒ Inbox approval (approver ≠ requester). */
export function previewBudget(proposed: Partial<Record<BudgetKey, number | undefined>>, current: Partial<Record<BudgetKey, number | undefined>>, tierDefault: Record<BudgetKey, number>): BudgetPreview {
  const changed: BudgetKey[] = []; const above: BudgetKey[] = []; const lowered: BudgetKey[] = [];
  for (const f of BUDGET_FIELDS) {
    const v = proposed[f.key];
    if (v === undefined || Number.isNaN(v)) continue;
    if (v < 0) return { changed, aboveDefault: above, lowered, needsApproval: false, invalid: `${f.label} must be ≥ 0` };
    if (v !== current[f.key]) changed.push(f.key);
    if (v > tierDefault[f.key]) above.push(f.key);
    if (current[f.key] !== undefined && v < current[f.key]!) lowered.push(f.key);
  }
  return { changed, aboveDefault: above, lowered, needsApproval: above.length > 0, invalid: changed.length ? null : 'change at least one limit' };
}
/** Parses form inputs ("" = keep) into numbers. */
export function parseLimits(raw: Partial<Record<BudgetKey, string>>): Partial<Record<BudgetKey, number>> {
  const out: Partial<Record<BudgetKey, number>> = {};
  for (const f of BUDGET_FIELDS) {
    const s = (raw[f.key] ?? '').trim();
    if (s === '') continue;
    const n = Number(s);
    out[f.key] = f.key === 'usd' ? n : Math.trunc(n);
  }
  return out;
}

// ---------------------------------------------------------------- policy matrix
export const ROW_GROUP_LABEL: Record<string, string> = { side_effect: 'Side-effect class', effect: 'Declared effects', git: 'Git operations', platform_rule: 'Platform rules', content: 'Content' };
export function approvalTone(v: string): Tone { return v === 'two_person' ? 'bad' : v === 'human' ? 'warn' : v === 'rule' ? 'ok' : 'muted'; }
export const APPROVAL_LABEL: Record<string, string> = { human: 'Human', two_person: '2 humans', rule: 'Rule', 'n/a': 'n/a (denied)' };

// ---------------------------------------------------------------- list wording (sessions page)
/** Session state in plain words + tone. ready_for_verification is NOT success: the quality gates decide. */
export const SESSION_STATE_TEXT: Record<string, { label: string; tone: Tone }> = {
  queued: { label: 'Queued', tone: 'muted' }, provisioning: { label: 'Starting sandbox', tone: 'muted' },
  running: { label: 'Running', tone: 'info' }, pausing: { label: 'Pausing', tone: 'warn' }, paused: { label: 'Paused', tone: 'warn' },
  ready_for_verification: { label: 'Handed to verification', tone: 'info' }, escalated: { label: 'Escalated to a person', tone: 'warn' },
  refused: { label: 'Refused by policy', tone: 'bad' }, failed: { label: 'Failed', tone: 'bad' }, cancelled: { label: 'Cancelled', tone: 'muted' },
};
export const sessionStateText = (state: string) => SESSION_STATE_TEXT[state] ?? { label: state.replace(/_/g, ' '), tone: 'warn' as Tone };

/**
 * Share of the session budget used, on the dimension closest to its limit (USD or tokens). null without a limit.
 * Used for the small spend bar in the sessions list.
 */
export function spendShare(spent: { tokens: number; usd: number } | null | undefined, limit: { tokens: number; usd: number } | null | undefined): { pct: number; dim: 'usd' | 'tokens' } | null {
  if (!spent || !limit) return null;
  const usd = limit.usd > 0 ? spent.usd / limit.usd : -1;
  const tok = limit.tokens > 0 ? spent.tokens / limit.tokens : -1;
  if (usd < 0 && tok < 0) return null;
  return usd >= tok ? { pct: Math.round(usd * 100), dim: 'usd' } : { pct: Math.round(tok * 100), dim: 'tokens' };
}

/** Problems worth a line at the top of the runtime summary (empty = healthy). */
export function runnerIssues(h: Pick<RunnerHealth, 'draining' | 'drivers' | 'profiles' | 'freeSlots' | 'backlog'>): string[] {
  const out: string[] = [];
  if (h.draining) out.push('The runner is draining: it finishes current sessions but takes no new ones.');
  for (const d of h.drivers) if (!d.healthy) out.push(`Sandbox driver ${d.name} is unavailable${d.detail ? `: ${d.detail}` : '.'}`);
  const refused = h.profiles.filter((p) => !p.attestable);
  if (refused.length) out.push(`${refused.length} sandbox profile${refused.length === 1 ? ' is' : 's are'} refused (cannot be attested): ${refused.map((p) => p.profileId).join(', ')}.`);
  if (h.freeSlots === 0 && h.backlog > 0) out.push(`All slots are busy and ${h.backlog} session${h.backlog === 1 ? ' is' : 's are'} waiting.`);
  return out;
}
