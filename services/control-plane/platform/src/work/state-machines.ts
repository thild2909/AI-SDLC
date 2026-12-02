/**
 * Unified state model — docs/03 §6.1 (work item) and §6.2 (task). Transition tables are exhaustive; each entry
 * declares the actor kinds allowed, the reason codes and a guard.
 * Invariants (docs/00 §4): agents never change task/work-item state; task → completed ONLY by the orchestrator
 * AND only with a passing gate summary.
 */
import type { Gate, TaskStatus, WorkItemStatus } from '../common/contracts.js';
import type { Actor, ActorKind } from '../common/tx.js';
import { evaluateGateSummary, type GateSummary } from './gate-summary.js';

export interface TransitionDef<S extends string, C, E> {
  from: S; to: S; actors: readonly ActorKind[]; reasons: readonly string[]; guard?: (ctx: C, entity: E) => string | null;
}
export type TransitionCheck<S extends string> =
  | { ok: true; from: S; to: S; reason: string }
  | { ok: false; from: S; to: S; error: 'INVALID_TRANSITION' | 'ACTOR_NOT_ALLOWED' | 'GUARD_FAILED'; message: string };

function check<S extends string, C extends { actor: Actor; reason?: string }, E>(table: readonly TransitionDef<S, C, E>[], from: S, to: S, ctx: C, entity: E): TransitionCheck<S> {
  const def = table.find((t) => t.from === from && t.to === to);
  if (!def) return { ok: false, from, to, error: 'INVALID_TRANSITION', message: `transition ${from} → ${to} is not defined` };
  if (!def.actors.includes(ctx.actor.kind)) return { ok: false, from, to, error: 'ACTOR_NOT_ALLOWED', message: `actor kind '${ctx.actor.kind}' may not perform ${from} → ${to} (allowed: ${def.actors.join(', ')})` };
  const reason = ctx.reason || def.reasons[0]!;
  if (!def.reasons.includes(reason)) return { ok: false, from, to, error: 'GUARD_FAILED', message: `reason '${reason}' not valid for ${from} → ${to} (expected one of: ${def.reasons.join(', ')})` };
  const err = def.guard?.(ctx, entity) ?? null;
  if (err) return { ok: false, from, to, error: 'GUARD_FAILED', message: err };
  return { ok: true, from, to, reason };
}

// ===================================================================== work item (§6.1)
export interface WorkItemTransitionContext {
  actor: Actor; reason?: string; note?: string; gateSummary?: GateSummary; planApprovalId?: string; approvalId?: string; evidenceIds?: string[];
}
const WI_ACTORS: readonly ActorKind[] = ['orchestrator', 'human', 'system'];
/** Humans must explain; the orchestrator's reason code is its explanation (it records details in its own events). */
const needNote = (what: string) => (c: WorkItemTransitionContext) => ((c.note && c.note.trim()) || c.actor.kind === 'orchestrator' ? null : `${what} requires a note`);
const needGate = (gate: Gate) => (c: WorkItemTransitionContext) => {
  const ev = evaluateGateSummary(c.gateSummary ? { ...c.gateSummary, requiredGates: [gate] } : undefined, [gate]);
  return ev.passed ? null : `gate ${gate} must pass (missing: ${ev.missing.join(',') || '-'}; failing: ${ev.failing.join(',') || '-'})`;
};

export const WORK_ITEM_TRANSITIONS: readonly TransitionDef<WorkItemStatus, WorkItemTransitionContext, unknown>[] = [
  { from: 'intake', to: 'discovery', actors: WI_ACTORS, reasons: ['triaged'] },
  // `g0_passed` (orchestrator wil-g0-evaluation, tiers requiring G0): the stored work-item G0 (discovery sign-off) must
  // have passed (or be validly waived). `discovery_complete` stays for tiers without G0 and runs started before it.
  { from: 'discovery', to: 'clarifying', actors: WI_ACTORS, reasons: ['discovery_complete', 'g0_passed'],
    guard: (c) => (c.reason === 'g0_passed' ? needGate('G0')(c) : null) },
  { from: 'clarifying', to: 'specified', actors: ['orchestrator', 'system'], reasons: ['g1_passed'], guard: needGate('G1') },
  { from: 'clarifying', to: 'rejected', actors: ['orchestrator', 'human'], reasons: ['rejected'], guard: needNote('rejection') },
  { from: 'specified', to: 'planned', actors: WI_ACTORS, reasons: ['plan_approved'], guard: (c) => (c.planApprovalId ? null : 'plan approval required') },
  { from: 'planned', to: 'in_progress', actors: ['orchestrator', 'system'], reasons: ['execution_started'] },
  { from: 'in_progress', to: 'verifying', actors: ['orchestrator', 'system'], reasons: ['tasks_completed'] },
  { from: 'verifying', to: 'in_progress', actors: ['orchestrator', 'system'], reasons: ['needs_fix'] },
  // `qa_passed` (orchestrator wil-qa-signoff): the work-item QA sign-off GQ passed on the integrated result.
  // `verification_passed` is kept only for lifecycle runs started before GQ existed (deprecated: no QA evidence).
  { from: 'verifying', to: 'awaiting_approval', actors: ['orchestrator', 'system'], reasons: ['qa_passed', 'verification_passed'],
    guard: (c) => (c.reason === 'qa_passed' ? needGate('GQ')(c) : null) },
  { from: 'awaiting_approval', to: 'releasing', actors: ['orchestrator', 'human'], reasons: ['approved'], guard: (c) => (c.approvalId ? null : 'approved release approval required') },
  { from: 'awaiting_approval', to: 'in_progress', actors: ['orchestrator', 'human'], reasons: ['changes_requested'], guard: needNote('changes request') },
  { from: 'releasing', to: 'done', actors: ['orchestrator', 'system'], reasons: ['g6_passed'], guard: (c) => needGate('G6')(c) ?? (c.evidenceIds && c.evidenceIds.length > 0 ? null : 'release evidence required') },
  { from: 'releasing', to: 'rolled_back', actors: ['orchestrator', 'human', 'system'], reasons: ['rollback'], guard: needNote('rollback') },
  { from: 'rolled_back', to: 'in_progress', actors: ['orchestrator', 'human'], reasons: ['rework'] },
  ...(['intake', 'discovery', 'clarifying', 'specified', 'planned', 'in_progress', 'verifying', 'awaiting_approval', 'releasing', 'rolled_back'] as const).map((from) => (
    { from, to: 'cancelled' as const, actors: ['orchestrator', 'human'] as const, reasons: ['cancelled'], guard: needNote('cancellation') })),
];
export const WORK_ITEM_TERMINAL: ReadonlySet<WorkItemStatus> = new Set(['done', 'rejected', 'cancelled']);
export const checkWorkItemTransition = (from: WorkItemStatus, to: WorkItemStatus, ctx: WorkItemTransitionContext) => check(WORK_ITEM_TRANSITIONS, from, to, ctx, undefined);

// ===================================================================== task (§6.2)
export interface TaskStateView { status: TaskStatus; attempt: number; maxAttempts: number; fencingToken?: number }
export interface TaskTransitionContext {
  actor: Actor; reason?: string; note?: string; depsCompleted?: boolean; fencingToken?: number; completionGuardPassed?: boolean;
  gateSummary?: GateSummary; humanDecisionRef?: string; errorCode?: string;
}
const ORCH: readonly ActorKind[] = ['orchestrator'];
const ORCH_SYS: readonly ActorKind[] = ['orchestrator', 'system'];
const ORCH_HARNESS: readonly ActorKind[] = ['orchestrator', 'harness'];

export const TASK_TRANSITIONS: readonly TransitionDef<TaskStatus, TaskTransitionContext, TaskStateView>[] = [
  { from: 'pending', to: 'ready', actors: ORCH_SYS, reasons: ['deps_completed'], guard: (c) => (c.depsCompleted ? null : 'dependencies not completed / not on frontier') },
  { from: 'ready', to: 'leased', actors: ORCH, reasons: ['worker_claimed'],
    guard: (c, t) => (!c.fencingToken || c.fencingToken <= 0 ? 'fencing token required' : t.fencingToken !== undefined && c.fencingToken <= t.fencingToken ? 'fencing token must increase' : null) },
  { from: 'leased', to: 'running', actors: ORCH_HARNESS, reasons: ['execution_started'], guard: (c, t) => (c.fencingToken !== undefined && c.fencingToken === t.fencingToken ? null : 'current fencing token required') },
  { from: 'running', to: 'paused', actors: ORCH_HARNESS, reasons: ['needs_input', 'approval_required', 'budget_ask'] },
  { from: 'paused', to: 'running', actors: ORCH, reasons: ['answered'], guard: (c) => (c.humanDecisionRef ? null : 'inbox answer reference required') },
  { from: 'running', to: 'checkpointed', actors: ORCH_HARNESS, reasons: ['periodic', 'pre_compaction'] },
  { from: 'checkpointed', to: 'running', actors: ORCH_HARNESS, reasons: ['resumed'] },
  { from: 'running', to: 'verifying', actors: ORCH_HARNESS, reasons: ['completion_claim_accepted'], guard: (c) => (c.completionGuardPassed ? null : 'completion claim did not pass the completion guard') },
  // `design_changes_requested` (orchestrator wil-design-review): a human reviewer requested changes to a design task
  // (contract / UI spec) whose gates passed — the revised design is a new session; no failing gate summary needed.
  // `team_review_needs_fix` (orchestrator wil-team-supervisor): a team supervisor's gates passed but its team-review@1
  // sent member tasks back — the supervisor re-runs after the members' repairs.
  { from: 'verifying', to: 'needs_fix', actors: ORCH, reasons: ['gate_failed', 'design_changes_requested', 'team_review_needs_fix'],
    guard: (c) => (c.reason === 'design_changes_requested' || c.reason === 'team_review_needs_fix' ? null : !c.gateSummary ? 'gate summary required' : evaluateGateSummary(c.gateSummary).passed ? 'gates passed — cannot send to needs_fix' : null) },
  // a team supervisor (team-review@1) sent a COMPLETED member task back for repair (wil-team-supervisor): the repair is a
  // new session under a NEW fencing token (needs_fix → leased), then the supervisor re-reviews.
  { from: 'completed', to: 'needs_fix', actors: ORCH, reasons: ['team_review_needs_fix'] },
  { from: 'needs_fix', to: 'running', actors: ORCH, reasons: ['repair_started'], guard: (_c, t) => (t.attempt < t.maxAttempts ? null : `repair limit reached (${t.attempt}/${t.maxAttempts}) — escalate`) },
  // repair attempt re-leased by the orchestrator with a NEW fencing token (docs/03 §6.2; Go orchestrator "new token next time")
  { from: 'needs_fix', to: 'leased', actors: ORCH, reasons: ['repair_claimed'],
    guard: (c, t) => (!c.fencingToken ? 'new fencing token required' : t.fencingToken !== undefined && c.fencingToken <= t.fencingToken ? 'repair must issue a NEW (greater) fencing token' : null) },
  { from: 'verifying', to: 'completed', actors: ORCH, reasons: ['gates_passed'],
    guard: (c) => {
      const ev = evaluateGateSummary(c.gateSummary);
      return ev.passed ? null : `completion requires a passing gate summary (missing: ${ev.missing.join(',') || '-'}; failing: ${ev.failing.join(',') || '-'})`;
    } },
  ...(['leased', 'running', 'paused', 'checkpointed', 'verifying'] as const).map((from) => ({ from, to: 'recovering' as const, actors: ORCH_SYS, reasons: ['lease_expired', 'worker_lost', 'lease_lost', 'revoked'] })),
  { from: 'recovering', to: 'leased', actors: ORCH, reasons: ['reconciled_new_lease'],
    guard: (c, t) => (!c.fencingToken ? 'new fencing token required' : t.fencingToken !== undefined && c.fencingToken <= t.fencingToken ? 'recovery must issue a NEW (greater) fencing token' : null) },
  { from: 'running', to: 'failed', actors: ORCH_SYS, reasons: ['non_retryable_error', 'budget_exhausted'], guard: (c) => (c.errorCode ? null : 'error code required') },
  { from: 'needs_fix', to: 'escalated', actors: ORCH_SYS, reasons: ['repair_limit', 'stall_breaker'],
    // the orchestrator owns the retry policy (its own attempt bound); other actors need the platform's bound reached
    guard: (c, t) => (c.reason === 'stall_breaker' || c.actor.kind === 'orchestrator' || t.attempt >= t.maxAttempts ? null : `repair limit not reached (${t.attempt}/${t.maxAttempts})`) },
  { from: 'paused', to: 'escalated', actors: ORCH_SYS, reasons: ['sla_timeout'] },
  // the orchestrator only resumes after an `approval_decided` signal from a human (it holds the decision)
  { from: 'escalated', to: 'ready', actors: ['orchestrator', 'human'], reasons: ['human_decision'], guard: (c) => (c.humanDecisionRef || c.actor.kind === 'orchestrator' ? null : 'human decision reference required') },
  ...(['pending', 'ready', 'leased', 'running', 'paused', 'checkpointed', 'verifying', 'needs_fix', 'recovering', 'escalated'] as const).map((from) => ({ from, to: 'cancelled' as const, actors: ['orchestrator', 'human'] as const, reasons: ['cancelled'] })),
];
/** Leaving these states releases the lease (Go orchestrator contract). */
export const RELEASES_LEASE: ReadonlySet<TaskStatus> = new Set(['completed', 'needs_fix', 'escalated', 'cancelled', 'failed', 'recovering']);
export const TASK_TERMINAL: ReadonlySet<TaskStatus> = new Set(['completed', 'failed', 'cancelled']);
export const TASK_ACTIVE: ReadonlySet<TaskStatus> = new Set(['leased', 'running', 'paused', 'checkpointed', 'verifying', 'needs_fix', 'recovering', 'escalated']);
export const checkTaskTransition = (task: TaskStateView, to: TaskStatus, ctx: TaskTransitionContext) => check(TASK_TRANSITIONS, task.status, to, ctx, task);

export interface TaskStatePatch {
  status: TaskStatus; attempt?: number; fencingToken?: number;
  verificationStatus?: 'unverified' | 'verifying' | 'verified' | 'failed' | 'stale'; gateSummary?: GateSummary;
}
export function taskTransitionEffects(task: TaskStateView, to: TaskStatus, ctx: TaskTransitionContext): TaskStatePatch {
  const patch: TaskStatePatch = { status: to };
  if (to === 'leased' && ctx.fencingToken !== undefined) patch.fencingToken = ctx.fencingToken;
  if (task.status === 'needs_fix' && (to === 'running' || to === 'leased')) patch.attempt = task.attempt + 1;
  if (to === 'verifying') patch.verificationStatus = 'verifying';
  if (to === 'needs_fix') { patch.verificationStatus = 'failed'; if (ctx.gateSummary) patch.gateSummary = ctx.gateSummary; }
  if (to === 'completed' && ctx.gateSummary) { patch.verificationStatus = 'verified'; patch.gateSummary = ctx.gateSummary; }
  return patch;
}
