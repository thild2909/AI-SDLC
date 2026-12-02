/** Pure helpers for work item pages (server- and client-safe). */

/**
 * Options whose meaning is "I'll provide the content" (e.g. "I will list the acceptance criteria", "Specific behaviour
 * (describe)", "Yes (list them with numbers)") are useless without text: the spec step then fails with BLOCKED_SPEC
 * ("no acceptance criteria could be derived") and the work item stalls. The answer form makes the text required for them.
 */
export function optionNeedsText(label: string | null | undefined): boolean {
  const l = (label ?? '').toLowerCase();
  return /^i will (list|describe|provide|write)\b/.test(l) || /\((describe|list[^)]*|name it|specify[^)]*)\)/.test(l);
}

/** Order-independent summary of clarification questions (id + status): changes whenever one is added or answered. */
export function questionsSignature(items: readonly { questionId: string; status: string }[]): string {
  return items.map((q) => `${q.questionId}:${q.status}`).sort().join(',');
}

// ---------------------------------------------------------------- lifecycle (work list pipeline rail)
/** The main delivery path, in order (platform WorkItemStatus minus the terminal off-ramps). */
export const PIPELINE = ['intake', 'discovery', 'clarifying', 'specified', 'planned', 'in_progress', 'verifying', 'awaiting_approval', 'releasing', 'done'] as const;
export type PipelineStage = (typeof PIPELINE)[number];
/** Off-ramps: the item left the pipeline without shipping (or was reverted). */
export const CLOSED = ['rolled_back', 'rejected', 'cancelled'] as const;
export type ClosedStage = (typeof CLOSED)[number];
export const WORK_STATUSES = [...PIPELINE, ...CLOSED] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

/** Stages where the item waits on a person (an answer or an approval), not on the agents. */
export const HUMAN_GATES: ReadonlySet<string> = new Set(['clarifying', 'awaiting_approval']);

export const PHASES = [
  { id: 'shape', label: 'Shape', hint: 'Understand and specify the request', stages: ['intake', 'discovery', 'clarifying', 'specified'] },
  { id: 'build', label: 'Build', hint: 'Agents plan, implement and verify', stages: ['planned', 'in_progress', 'verifying'] },
  { id: 'ship', label: 'Ship', hint: 'Approve and release', stages: ['awaiting_approval', 'releasing', 'done'] },
] as const satisfies ReadonlyArray<{ id: string; label: string; hint: string; stages: readonly PipelineStage[] }>;

export const STAGE_LABEL: Record<WorkStatus, string> = {
  intake: 'Intake', discovery: 'Discovery', clarifying: 'Clarifying', specified: 'Specified', planned: 'Planned',
  in_progress: 'In progress', verifying: 'Verifying', awaiting_approval: 'Awaiting approval', releasing: 'Releasing', done: 'Done',
  rolled_back: 'Rolled back', rejected: 'Rejected', cancelled: 'Cancelled',
};

/** 0-based position on the main path, or null for a closed item. */
export const pipelineIndex = (status: string): number | null => {
  const i = (PIPELINE as readonly string[]).indexOf(status);
  return i < 0 ? null : i;
};
export const isClosed = (status: string) => (CLOSED as readonly string[]).includes(status);
/** Still moving: on the path and not done. */
export const isInFlight = (status: string) => pipelineIndex(status) !== null && status !== 'done';

export interface PipelineCounts { byStatus: Record<WorkStatus, number>; inFlight: number; waitingOnPeople: number; total: number; partial: boolean }

/** Counts per stage for the rail. `partial` = the sample was capped (more items exist than were counted). */
export function pipelineCounts(items: ReadonlyArray<{ status: string }>, partial = false): PipelineCounts {
  const byStatus = Object.fromEntries(WORK_STATUSES.map((s) => [s, 0])) as Record<WorkStatus, number>;
  let inFlight = 0; let waitingOnPeople = 0;
  for (const w of items) {
    if (w.status in byStatus) byStatus[w.status as WorkStatus] += 1;
    if (isInFlight(w.status)) inFlight += 1;
    if (HUMAN_GATES.has(w.status)) waitingOnPeople += 1;
  }
  return { byStatus, inFlight, waitingOnPeople, total: items.length, partial };
}

/** Risk tiers worth calling out in a list (T0/T1 are routine and stay quiet). */
export const notableRisk = (tier: string | null | undefined) => !!tier && /^T[2-4]$/.test(tier);
/** Ambiguity at or above this means the request is still unclear (agents will ask questions). */
export const UNCLEAR_AMBIGUITY = 0.5;

// ---------------------------------------------------------------- work item detail: "what is happening now"
export type NowTone = 'person' | 'agents' | 'done' | 'stopped';
export interface NowState { tone: NowTone; headline: string; detail: string | null }

const TASK_ACTIVE = new Set(['ready', 'leased', 'running', 'verifying', 'recovering', 'needs_fix', 'checkpointed', 'paused']);

/**
 * One plain sentence for the top of a work item: who holds it right now and what happens next.
 * Order: closed → waiting on people (inbox items, open blocking questions) → agents working.
 */
export function nowState(input: {
  status: string; waitingOnPeople: number; openQuestions: number; blockingQuestions: number;
  tasks: ReadonlyArray<{ status: string }>; lastReason?: string | null;
}): NowState {
  const { status, tasks } = input;
  if (status === 'done') return { tone: 'done', headline: 'Shipped.', detail: null };
  if (isClosed(status)) return { tone: 'stopped', headline: `${STAGE_LABEL[status as WorkStatus]}.`, detail: input.lastReason ?? null };
  const done = tasks.filter((t) => t.status === 'completed').length;
  const escalated = tasks.filter((t) => t.status === 'escalated').length;
  if (input.waitingOnPeople > 0 || escalated > 0) {
    const n = Math.max(input.waitingOnPeople, escalated);
    return { tone: 'person', headline: `Waiting on a person (${n} decision${n === 1 ? '' : 's'}).`, detail: 'The agents continue once these are decided.' };
  }
  if (input.blockingQuestions > 0) {
    return { tone: 'person', headline: `${input.blockingQuestions} blocking question${input.blockingQuestions === 1 ? '' : 's'} to answer.`, detail: 'The spec cannot be finished until they are answered.' };
  }
  const active = tasks.filter((t) => TASK_ACTIVE.has(t.status)).length;
  if (tasks.length && active) return { tone: 'agents', headline: `Agents are working: ${done} of ${tasks.length} tasks done.`, detail: null };
  const label = STAGE_LABEL[status as WorkStatus] ?? status;
  const open = input.openQuestions ? ` ${input.openQuestions} optional question${input.openQuestions === 1 ? '' : 's'} open.` : '';
  return { tone: 'agents', headline: `${label}: the agents have it.`, detail: open.trim() || null };
}

// ---------------------------------------------------------------- projects: activity per project
export interface ProjectActivity { inFlight: number; waitingOnPeople: number; done: number; lastUpdated: string | null }

/** Work activity per project from one list of work items (any order). */
export function projectActivity(items: ReadonlyArray<{ projectId: string; status: string; updatedAt: string }>): Map<string, ProjectActivity> {
  const out = new Map<string, ProjectActivity>();
  for (const w of items) {
    const a = out.get(w.projectId) ?? { inFlight: 0, waitingOnPeople: 0, done: 0, lastUpdated: null };
    if (isInFlight(w.status)) a.inFlight += 1;
    if (HUMAN_GATES.has(w.status)) a.waitingOnPeople += 1;
    if (w.status === 'done') a.done += 1;
    if (!a.lastUpdated || w.updatedAt > a.lastUpdated) a.lastUpdated = w.updatedAt;
    out.set(w.projectId, a);
  }
  return out;
}

// ---------------------------------------------------------------- who holds each stage (board columns, activity feed)
/** Owner of a lifecycle stage: the agent role that works it, a person (human gates), or nobody (finished / closed). */
export type StageOwner = { kind: 'agent'; role: string; label: string } | { kind: 'person'; label: string } | { kind: 'none'; label: string };
export const STAGE_OWNER: Record<WorkStatus, StageOwner> = {
  intake: { kind: 'agent', role: 'product', label: 'Product Agent' },
  discovery: { kind: 'agent', role: 'ba', label: 'Business Analyst Agent' },
  clarifying: { kind: 'person', label: 'You' },
  specified: { kind: 'agent', role: 'planner', label: 'Planner Agent' },
  planned: { kind: 'agent', role: 'supervisor', label: 'Team Supervisor' },
  in_progress: { kind: 'agent', role: 'developer', label: 'Developer Agent' },
  verifying: { kind: 'agent', role: 'verifier', label: 'Verifier Agent' },
  awaiting_approval: { kind: 'person', label: 'Approver' },
  releasing: { kind: 'agent', role: 'release', label: 'Release Agent' },
  done: { kind: 'none', label: 'Shipped' },
  rolled_back: { kind: 'none', label: 'Rolled back' },
  rejected: { kind: 'none', label: 'Rejected' },
  cancelled: { kind: 'none', label: 'Cancelled' },
};
export const stageOwner = (status: string): StageOwner => (STAGE_OWNER as Record<string, StageOwner>)[status] ?? { kind: 'none', label: status };
/** An agent holds the item right now (it moves without anyone acting). */
export const agentsWorking = (status: string) => stageOwner(status).kind === 'agent';

/** Display name of an event actor (`user:alice`, `agent:developer`, `service:orchestrator`, `system:gates`, …). */
export function actorLabel(actor: string | null | undefined, roleLabels: Record<string, string> = {}): { label: string; kind: 'person' | 'agent' | 'system' } {
  const a = actor ?? '';
  const i = a.indexOf(':');
  const kind = i < 0 ? '' : a.slice(0, i);
  const rest = i < 0 ? a : a.slice(i + 1);
  if (kind === 'user' || kind === 'human') return { label: rest || 'Someone', kind: 'person' };
  if (kind === 'agent') return { label: roleLabels[rest] ?? `${rest.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())} Agent`, kind: 'agent' };
  if (kind.startsWith('autopilot')) return { label: 'Autopilot', kind: 'system' };
  const name = rest.replace(/[-_]/g, ' ').replace(/^./, (c) => c.toUpperCase()) || 'Platform';
  return { label: name, kind: 'system' };
}
