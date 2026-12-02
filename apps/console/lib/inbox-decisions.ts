/**
 * Which Inbox decisions end or discard work. The Workspace assistant never takes those itself, not even in Autonomous
 * mode: rejecting a package or resolving an escalation with a cancel-like option becomes a decision card the user clicks.
 * Pure module (tested in test/inbox-decisions.test.ts).
 */
export interface DecisionOption { id: string; label: string }

export const DESTRUCTIVE_OPTION = /\b(cancel|abort|reject|abandon|discard|drop|terminate|close|kill|stop)\b/i;

/** Rejecting a package or resolving an escalation with a cancel-like option ends or discards work. */
export function isDestructiveDecision(decision: 'approve' | 'reject' | 'resolve', optionId: string | undefined, options: { id: string; label: string }[]): boolean {
  if (decision === 'reject') return true;
  if (decision !== 'resolve' || !optionId) return false;
  const o = options.find((x) => x.id === optionId);
  return DESTRUCTIVE_OPTION.test(optionId.replace(/[_-]/g, ' ')) || (!!o && DESTRUCTIVE_OPTION.test(o.label));
}

/** Default escalation option when the model gives none: the recommended one unless destructive, else retry / replan / first safe. */
export function safeDefaultOption(options: { id: string; label: string }[], recommended: string | null): string {
  const safe = options.filter((o) => !isDestructiveDecision('resolve', o.id, options));
  if (recommended && safe.some((o) => o.id === recommended)) return recommended;
  return ['retry', 'replan'].find((x) => safe.some((o) => o.id === x)) ?? safe[0]?.id ?? recommended ?? options[0]?.id ?? 'retry';
}
