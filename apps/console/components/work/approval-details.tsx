/**
 * What an approval is about, from the package `details` the orchestrator attached (server- and client-safe).
 * For spec approvals (`spec:<workItemId>`) this is the AI-drafted spec — goal, acceptance criteria, non-goals and the
 * replay score — which otherwise is not visible anywhere before approval (the spec is held by the AI service).
 * All values are untrusted data: rendered as text only.
 */
const asText = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v));

/** An acceptance criterion may arrive as text or as {id, text | statement | given/when/then, …}. */
function criterion(v: unknown): { id: string | null; text: string } {
  if (typeof v === 'string') return { id: null, text: v };
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const gwt = ['given', 'when', 'then'].filter((k) => o[k]).map((k) => `${k.toUpperCase()} ${asText(o[k])}`).join(' ');
    const text = asText(o.text ?? o.statement ?? o.description ?? o.criterion) || gwt || asText(o);
    return { id: asText(o.id ?? o.ac_id ?? o.acId) || null, text };
  }
  return { id: null, text: asText(v) };
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]);

export function hasApprovalDetails(details: Record<string, unknown> | null | undefined): boolean {
  return !!details && ['goal', 'acceptance', 'non_goals', 'summary', 'plan_hash', 'tasks'].some((k) => details[k] !== undefined);
}

export function ApprovalDetails({ details }: { details: Record<string, unknown> | null | undefined }) {
  if (!details || !hasApprovalDetails(details)) return null;
  const goal = asText(details.goal);
  const acceptance = list(details.acceptance).map(criterion);
  const nonGoals = list(details.non_goals ?? details.nonGoals).map(asText).filter(Boolean);
  const replay = typeof details.replay_score === 'number' ? details.replay_score : null;
  const version = details.spec_version ?? details.specVersion;
  const tasks = list(details.tasks);
  return (
    <section className="space-y-2 rounded-xl border border-line p-3 text-sm dark:border-line-dark" aria-label="What is being approved">
      <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">What you are approving{version !== undefined ? ` · spec v${asText(version)}` : ''}{replay !== null ? ` · replay score ${replay.toFixed(2)}` : ''}</p>
      {goal ? <p><span className="font-medium">Goal:</span> {goal}</p> : null}
      {acceptance.length ? (
        <div>
          <p className="font-medium">Acceptance criteria ({acceptance.length})</p>
          <ol className="ml-5 list-decimal space-y-0.5">{acceptance.map((c, i) => <li key={i}>{c.id ? <span className="mono muted mr-1">{c.id}</span> : null}{c.text}</li>)}</ol>
        </div>
      ) : null}
      {nonGoals.length ? <div><p className="font-medium">Non-goals</p><ul className="ml-5 list-disc">{nonGoals.map((n, i) => <li key={i}>{n}</li>)}</ul></div> : null}
      {tasks.length ? <p><span className="font-medium">Tasks:</span> {tasks.length}</p> : null}
    </section>
  );
}
