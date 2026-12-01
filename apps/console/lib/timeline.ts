/**
 * Work-item lifecycle timeline (docs/03 §6). Pure: maps the platform's transition list onto the canonical
 * happy path so the UI shows done / current / upcoming steps plus off-path (terminal or rework) states.
 */
export const LIFECYCLE = ['intake', 'discovery', 'clarifying', 'specified', 'planned', 'in_progress', 'verifying', 'awaiting_approval', 'releasing', 'done'] as const;
export const TERMINAL = new Set(['done', 'rolled_back', 'rejected', 'cancelled']);
export const FAILED_TERMINAL = new Set(['rolled_back', 'rejected', 'cancelled']);

export interface TransitionLike { from: string | null; to: string; at: string; actor: string; reason: string | null }
export type StepState = 'done' | 'current' | 'upcoming' | 'skipped';
export interface TimelineStep { status: string; state: StepState; at: string | null; actor: string | null; reason: string | null; visits: number }
export interface TimelineView { steps: TimelineStep[]; current: string; terminal: string | null; history: (TransitionLike & { backwards: boolean })[]; durationMs: number | null }

const idx = (s: string) => (LIFECYCLE as readonly string[]).indexOf(s);

/** `current` is the work item's status (authoritative); transitions only annotate the steps. */
export function buildTimeline(transitions: readonly TransitionLike[], current: string): TimelineView {
  const history = [...transitions]
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((t) => ({ ...t, backwards: t.from !== null && idx(t.to) >= 0 && idx(t.from) > idx(t.to) }));
  const visited = new Map<string, { at: string; actor: string; reason: string | null; visits: number }>();
  for (const t of history) {
    const v = visited.get(t.to);
    visited.set(t.to, { at: t.at, actor: t.actor, reason: t.reason, visits: (v?.visits ?? 0) + 1 });
  }
  const terminal = FAILED_TERMINAL.has(current) ? current : null;
  // furthest on-path status reached; for a failed terminal: the last on-path status before it
  let reach = idx(current);
  if (reach < 0) {
    const lastOnPath = [...history].reverse().find((t) => idx(t.to) >= 0);
    reach = lastOnPath ? idx(lastOnPath.to) : 0;
  }
  const steps: TimelineStep[] = LIFECYCLE.map((status, i) => {
    const v = visited.get(status);
    let state: StepState;
    if (i < reach) state = v ? 'done' : 'skipped';
    else if (i === reach) state = terminal || current === 'done' ? 'done' : 'current';
    else state = 'upcoming';
    return { status, state, at: v?.at ?? null, actor: v?.actor ?? null, reason: v?.reason ?? null, visits: v?.visits ?? 0 };
  });
  const first = history[0]?.at;
  const last = history[history.length - 1]?.at;
  const d = first && last ? new Date(last).getTime() - new Date(first).getTime() : null;
  return { steps, current, terminal, history, durationMs: d !== null && Number.isFinite(d) ? d : null };
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '-';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
