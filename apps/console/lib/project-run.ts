/**
 * "Human as Requester" project runs (platform `projectRuns.*`): phase / status / board / decision labels, the phase
 * timeline, request-form parsing and a narrow reader for the delivery package. Pure (no React), server- and client-safe.
 */
import type { Tone } from './status';

// ------------------------------------------------------------------ modes
export const AUTONOMY_MODES = ['supervised', 'requester'] as const;
export type AutonomyMode = (typeof AUTONOMY_MODES)[number];
export const MODE_LABEL: Record<AutonomyMode, string> = { supervised: 'Supervised', requester: 'Requester' };
export const MODE_SUMMARY: Record<AutonomyMode, string> = {
  supervised: 'You approve every step the risk tier requires. Nothing is decided for you; the AI prepares each decision and waits.',
  requester: 'The AI decides routine and reversible technical work and logs every decision. You are asked only business decisions: confirming the PRD and scope, spending money, releasing to production, irreversible data changes, accepting security risks and external commitments.',
};

// ------------------------------------------------------------------ phases
/** Workflow phases in delivery order (ProjectLifecycle). Terminal failure phases are kept apart. */
export const PHASES = [
  'intake', 'discovery', 'clarifying', 'prd', 'awaiting_prd_confirmation', 'decomposing', 'awaiting_backlog_acceptance', 'estimating',
  'delivering', 'awaiting_requester', 'acceptance', 'releasing', 'monitoring', 'delivered',
] as const;
export type Phase = (typeof PHASES)[number];
export const END_PHASES = ['failed', 'cancelled', 'stopped'] as const;

export const PHASE_LABEL: Record<string, string> = {
  intake: 'Request received', discovery: 'Understanding the request', clarifying: 'Clarifying questions', prd: 'Writing the PRD',
  awaiting_prd_confirmation: 'Waiting for PRD confirmation', decomposing: 'Breaking into features and stories', awaiting_backlog_acceptance: 'Waiting for backlog acceptance',
  estimating: 'Estimating', delivering: 'Building', awaiting_requester: 'Waiting for you', acceptance: 'Acceptance', releasing: 'Releasing',
  monitoring: 'Monitoring', delivered: 'Delivered', failed: 'Failed', cancelled: 'Cancelled', stopped: 'Stopped',
};
/** Phases in which the run waits on the requester. */
export const WAITING_PHASES: ReadonlySet<string> = new Set(['awaiting_prd_confirmation', 'awaiting_backlog_acceptance', 'awaiting_requester']);

export const phaseLabel = (p: string | null | undefined) => (p ? PHASE_LABEL[p] ?? p.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : '-');
export const phaseIndex = (p: string | null | undefined) => (PHASES as readonly string[]).indexOf(p ?? '');

export type StepState = 'done' | 'current' | 'waiting' | 'pending' | 'failed';
export interface TimelineStep { phase: string; label: string; state: StepState; at: string | null; note: string | null }

/**
 * Phase rail of a run: every phase in order with its state. Phases before the current one are `done` (even when the
 * workflow skipped them, e.g. no clarification needed), the current one is `current` / `waiting` (needs the requester)
 * or `failed` when the run ended in failed / cancelled / stopped; `at` / `note` come from the last timeline entry of the phase.
 */
export function timelineSteps(timeline: readonly { phase: string; at: string; note?: string | undefined }[], phase: string, status: string): TimelineStep[] {
  const last = new Map<string, { at: string; note?: string | undefined }>();
  for (const e of timeline) last.set(e.phase, e);
  const ended = (END_PHASES as readonly string[]).includes(phase) || ['failed', 'cancelled', 'stopped'].includes(status);
  // where the run stopped: current phase, else the furthest phase reached in the timeline
  let cur = phaseIndex(phase);
  if (cur < 0) for (const e of timeline) cur = Math.max(cur, phaseIndex(e.phase));
  const done = status === 'done' || phase === 'delivered';
  return PHASES.map((p, i) => {
    const hit = last.get(p);
    let state: StepState = 'pending';
    if (done || i < cur) state = 'done';
    else if (i === cur) state = ended ? 'failed' : WAITING_PHASES.has(p) || status === 'waiting_user' ? 'waiting' : 'current';
    return { phase: p, label: phaseLabel(p), state, at: hit?.at ?? null, note: hit?.note ?? null };
  });
}

// ------------------------------------------------------------------ run status
export const RUN_STATUSES = ['starting', 'running', 'waiting_user', 'done', 'failed', 'cancelled', 'stopped'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const RUN_STATUS_LABEL: Record<RunStatus, string> = {
  starting: 'Starting', running: 'Running', waiting_user: 'Waiting for you', done: 'Delivered', failed: 'Failed', cancelled: 'Cancelled', stopped: 'Stopped',
};
export const isActiveRun = (status: string | null | undefined) => status === 'starting' || status === 'running' || status === 'waiting_user';
export function runStatusTone(status: string | null | undefined): Tone {
  switch (status) {
    case 'done': return 'ok';
    case 'running': case 'starting': return 'info';
    case 'waiting_user': case 'stopped': return 'warn';
    case 'failed': return 'bad';
    case 'cancelled': return 'muted';
    default: return 'warn';
  }
}
export const runStatusLabel = (s: string | null | undefined) => (s ? RUN_STATUS_LABEL[s as RunStatus] ?? s : '-');

// ------------------------------------------------------------------ stories board
export const BOARD_COLUMNS = ['backlog', 'blocked', 'in_progress', 'review', 'releasing', 'done', 'stopped'] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];
export const BOARD_COLUMN_LABEL: Record<BoardColumn, string> = {
  backlog: 'Backlog', blocked: 'Blocked by dependencies', in_progress: 'In progress', review: 'In review', releasing: 'Releasing', done: 'Done', stopped: 'Stopped',
};
/** Board columns in display order (known first, then any column the platform adds later), with their stories. */
export function boardColumns<S>(board: Record<string, readonly S[]> | null | undefined): Array<{ column: string; label: string; stories: readonly S[] }> {
  const b = board ?? {};
  const extra = Object.keys(b).filter((k) => !(BOARD_COLUMNS as readonly string[]).includes(k)).sort();
  return [...BOARD_COLUMNS, ...extra].map((c) => ({ column: c, label: BOARD_COLUMN_LABEL[c as BoardColumn] ?? c.replace(/_/g, ' '), stories: b[c] ?? [] }));
}

// ------------------------------------------------------------------ decisions
export const DECISION_CLASS_LABEL: Record<string, string> = {
  routine_technical: 'Routine technical', reversible_technical: 'Reversible technical', business_critical: 'Business-critical',
};
export const DECISION_CLASS_TONE: Record<string, Tone> = { routine_technical: 'muted', reversible_technical: 'info', business_critical: 'warn' };
export const SUBTYPE_LABEL: Record<string, string> = {
  requirements: 'Requirements / scope', financial: 'Financial', production_release: 'Production release', irreversible_data: 'Irreversible data',
  security_risk: 'Security risk', external_commitment: 'External commitment',
};
export const OUTCOME_LABEL: Record<string, string> = { auto_approved: 'Approved by policy', auto_answered: 'Answered by policy', auto_resolved: 'Resolved by policy', asked_user: 'Asked you' };
export const outcomeTone = (o: string): Tone => (o === 'asked_user' ? 'warn' : o.startsWith('auto_') ? 'ok' : 'muted');
export const decisionClassLabel = (c: string | null | undefined) => (c ? DECISION_CLASS_LABEL[c] ?? c : '-');
export const subtypeLabel = (s: string | null | undefined) => (s ? SUBTYPE_LABEL[s] ?? s : '-');
export const outcomeLabel = (o: string | null | undefined) => (o ? OUTCOME_LABEL[o] ?? o : '-');

export function decisionCounts(ds: readonly { outcome: string; decisionClass: string }[]): { total: number; auto: number; asked: number; business: number } {
  return {
    total: ds.length, auto: ds.filter((d) => d.outcome !== 'asked_user').length, asked: ds.filter((d) => d.outcome === 'asked_user').length,
    business: ds.filter((d) => d.decisionClass === 'business_critical').length,
  };
}

// ------------------------------------------------------------------ request form
export const REQUEST_MIN = 10;
export const REQUEST_MAX = 20_000;
export const RUN_ATTACHMENTS_MAX = 10;

export interface BudgetFields { maxUsd?: string; maxTokens?: string; deadlineHours?: string; wipLimit?: string; maxReworkPerStory?: string; includeShould?: boolean }
export interface RunBudget { maxUsd?: number; maxTokens?: number; deadlineHours?: number; maxRounds?: number; maxReworkPerStory?: number; wipLimit?: number; includeShould?: boolean }

/**
 * Parses the optional budget inputs (blank = not set). Mirrors the platform's zod bounds so the user sees errors before
 * submitting. Returns `budget` undefined when nothing was set.
 */
export function parseBudget(f: BudgetFields): { budget?: RunBudget; errors: string[] } {
  const errors: string[] = []; const out: RunBudget = {};
  const num = (raw: string | undefined, label: string, opts: { int?: boolean; min: number; max: number; exclusiveMin?: boolean }): number | undefined => {
    const s = (raw ?? '').trim().replace(/,/g, '');
    if (!s) return undefined;
    const n = Number(s);
    if (!Number.isFinite(n) || (opts.int && !Number.isInteger(n)) || (opts.exclusiveMin ? n <= opts.min : n < opts.min) || n > opts.max) {
      errors.push(`${label} must be ${opts.int ? 'a whole number' : 'a number'} ${opts.exclusiveMin ? `above ${opts.min}` : `from ${opts.min}`} up to ${opts.max.toLocaleString('en-US')}`);
      return undefined;
    }
    return n;
  };
  const maxUsd = num(f.maxUsd, 'Budget (USD)', { min: 0, max: 1_000_000, exclusiveMin: true });
  const maxTokens = num(f.maxTokens, 'Token budget', { int: true, min: 0, max: 10_000_000_000, exclusiveMin: true });
  const deadlineHours = num(f.deadlineHours, 'Deadline (hours)', { min: 0, max: 24 * 365, exclusiveMin: true });
  const wipLimit = num(f.wipLimit, 'Stories in parallel', { int: true, min: 1, max: 20 });
  const maxReworkPerStory = num(f.maxReworkPerStory, 'Rework rounds per story', { int: true, min: 0, max: 10 });
  if (maxUsd !== undefined) out.maxUsd = maxUsd;
  if (maxTokens !== undefined) out.maxTokens = maxTokens;
  if (deadlineHours !== undefined) out.deadlineHours = deadlineHours;
  if (wipLimit !== undefined) out.wipLimit = wipLimit;
  if (maxReworkPerStory !== undefined) out.maxReworkPerStory = maxReworkPerStory;
  if (f.includeShould === false) out.includeShould = false;
  return Object.keys(out).length ? { budget: out, errors } : { errors };
}

/** Problem with the request text (null when it can be submitted). */
export function requestProblem(text: string): string | null {
  const t = text.trim();
  if (t.length < REQUEST_MIN) return `Describe what you want in at least ${REQUEST_MIN} characters.`;
  if (t.length > REQUEST_MAX) return `The request is too long (${t.length.toLocaleString('en-US')} of ${REQUEST_MAX.toLocaleString('en-US')} characters). Attach long material as a document instead.`;
  return null;
}

/** Default run title: first line / sentence of the request, at most 80 characters. */
export function suggestTitle(request: string): string {
  const firstLine = request.trim().split(/\r?\n/)[0] ?? '';
  const sentence = firstLine.split(/(?<=[.!?。])\s/)[0] ?? firstLine;
  return sentence.length > 80 ? `${sentence.slice(0, 79).trimEnd()}…` : sentence;
}

export const runHref = (projectId: string, runId?: string | null) => `/projects/${encodeURIComponent(projectId)}/run${runId ? `?runId=${encodeURIComponent(runId)}` : ''}`;
export const inboxItemHref = (itemId: string) => `/inbox?item=${encodeURIComponent(itemId)}`;

// ------------------------------------------------------------------ delivery package
export interface DeliveryView {
  summary: string | null; generatedAt: string | null;
  prd: { goal: string; requirements: string[]; acceptance: string[]; nonGoals: string[] } | null;
  stories: Array<{ workItemId: string; title: string; level: string; priority: string | null; status: string }>;
  release: { status: string; version: string | null; reason: string | null; releaseId: string | null; environment: string | null } | null;
  acceptance: { passed: boolean; mustDone: number; mustTotal: number; storiesDelivered: number; storiesTotal: number; notes: string[]; uncovered: string[] } | null;
  links: Array<{ label: string; href: string }>;
  usage: { tokens: number; usd: number } | null;
  decisions: { total: number; autoDecided: number; askedUser: number } | null;
}

const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const numOr = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : d);
/** PRD list entries may be strings or objects ({id, text} / {statement} / {description} …). */
function textList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => {
    if (typeof x === 'string') return x;
    const o = rec(x);
    if (!o) return '';
    const t = str(o.text) ?? str(o.statement) ?? str(o.description) ?? str(o.title) ?? str(o.requirement) ?? str(o.criterion);
    const id = str(o.id);
    return t ? (id ? `${id}: ${t}` : t) : JSON.stringify(o);
  }).filter(Boolean);
}
const LINK_LABEL: Record<string, string> = { backlog: 'Backlog', run: 'Project run', deployments: 'Deployments', monitoring: 'Monitoring' };

/**
 * Reads the run's delivery package (an open JSON object written by the workflow) into a typed view. Unknown / malformed
 * parts become null / empty; links are kept only when they are console-relative paths (no external redirects).
 */
export function readDelivery(delivery: unknown): DeliveryView | null {
  const d = rec(delivery);
  if (!d) return null;
  const prd = rec(d.prd);
  const rel = rec(d.release);
  const usage = rec(d.usage);
  const dec = rec(d.decisions);
  const acc = rec(d.acceptance);
  const links = Object.entries(rec(d.links) ?? {})
    .filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].startsWith('/') && !e[1].startsWith('//') && !/\/null(\b|$)|\/undefined(\b|$)/.test(e[1]))
    .map(([k, href]) => ({ label: LINK_LABEL[k] ?? k.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()), href }));
  return {
    summary: str(d.summary) ?? str(d.message) ?? null,
    generatedAt: str(d.generatedAt),
    prd: prd ? { goal: str(prd.goal) ?? '', requirements: textList(prd.requirements), acceptance: textList(prd.acceptance), nonGoals: textList(prd.nonGoals) } : null,
    stories: (Array.isArray(d.stories) ? d.stories : []).map(rec).filter((s): s is Record<string, unknown> => !!s && !!str(s.workItemId)).map((s) => ({
      workItemId: String(s.workItemId), title: str(s.title) ?? String(s.workItemId), level: str(s.level) ?? 'story', priority: str(s.priority), status: str(s.status) ?? 'unknown',
    })),
    release: rel ? { status: str(rel.status) ?? 'unknown', version: str(rel.version), reason: str(rel.reason), releaseId: str(rel.releaseId), environment: str(rel.environment) } : null,
    acceptance: acc ? {
      passed: acc.passed === true, mustDone: numOr(acc.mustDone), mustTotal: numOr(acc.mustTotal), storiesDelivered: numOr(acc.storiesDelivered), storiesTotal: numOr(acc.storiesTotal),
      notes: textList(acc.notes), uncovered: textList(acc.uncovered),
    } : null,
    links,
    usage: usage ? { tokens: numOr(usage.tokens), usd: numOr(usage.usd) } : null,
    decisions: dec ? { total: numOr(dec.total), autoDecided: numOr(dec.autoDecided), askedUser: numOr(dec.askedUser) } : null,
  };
}

/** Change signature of a run view: the run page re-renders when it changes (auto-refresh). */
export function runSignature(v: {
  run: { status: string; phase: string; updatedAt: string }; stories: readonly { workItemId: string; status: string; orchestration?: string | null }[];
  waitingForYou: readonly { itemId: string }[]; decisions: readonly unknown[]; delivery: unknown;
}): string {
  return [v.run.status, v.run.phase, v.run.updatedAt, v.stories.map((s) => `${s.workItemId}:${s.status}:${s.orchestration ?? ''}`).join(','),
    v.waitingForYou.map((w) => w.itemId).join(','), v.decisions.length, v.delivery ? 1 : 0].join('|');
}
