/**
 * "Quality" of a work item (SDLC stage 6): the QA report the work-item gate GQ evaluates — tasks with their gates,
 * acceptance-criteria coverage, the verifier's re-run on the integrated result, bug reports (open findings + failing
 * gates + unproven ACs) and the QA sign-off. Source: tRPC `workItems.qaReport` (platform evidence/qa-report.ts).
 */
import { ErrorPanel, Mono, Notice } from '@/components/ui';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import type { ServerApi } from '@/lib/server/trpc';

const VERDICT: Record<string, { label: string; tone: 'info' | 'warn' | 'bad' }> = {
  passed: { label: 'QA passed', tone: 'info' },
  blocked: { label: 'QA not complete', tone: 'warn' },
  failed: { label: 'QA failed', tone: 'bad' },
};
const SEVERITY_TEXT: Record<string, string> = {
  critical: 'text-red-700 dark:text-red-400', high: 'text-red-700 dark:text-red-400', medium: 'text-amber-700 dark:text-amber-400',
};
const PRE_EXECUTION = new Set(['draft', 'intake', 'discovery', 'clarifying', 'specified', 'planned']);

export async function QaSection({ client, workItemId, status }: { client: ServerApi; workItemId: string; status: string }) {
  if (PRE_EXECUTION.has(status)) return <p className="muted text-sm">QA starts after the agents have built the change.</p>;
  const r = await settle(client.workItems.qaReport.query({ id: workItemId }));
  if (!r.ok) return <ErrorPanel error={r.error} context="workItems.qaReport" />;
  const q = r.data;
  const v = VERDICT[q.verdict] ?? VERDICT.blocked!;
  const problems = [...q.failures, ...q.blockers];

  const signoff = !q.signoff.required ? `not needed at ${q.tier}`
    : q.signoff.decision === 'approved' ? `approved${q.signoff.by ? ` by ${q.signoff.by}` : ''}`
      : q.signoff.decision ? humanize(q.signoff.decision).toLowerCase() : 'not requested yet';
  const stats: Array<{ label: string; value: string; ok: boolean }> = [
    { label: 'Tasks done', value: `${q.totals.completed} / ${q.totals.tasks}`, ok: q.totals.completed === q.totals.tasks },
    { label: 'Criteria proven', value: `${q.totals.proven} / ${q.totals.acceptance}`, ok: q.totals.proven === q.totals.acceptance },
    { label: 'Verifier', value: humanize(q.verifier.status), ok: q.verifier.status === 'passed' },
    { label: 'Open bugs', value: String(q.totals.openBugs), ok: q.totals.openBugs === 0 },
  ];

  return (
    <div className="space-y-6">
      <Notice tone={v.tone}><span className="font-medium">{v.label}</span><span className="muted"> · sign-off {signoff}</span></Notice>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {stats.map((s) => (
          <div key={s.label} className="panel px-4 py-3">
            <dt className="muted text-xs">{s.label}</dt>
            <dd className={`mt-0.5 text-lg font-semibold tabular-nums ${s.ok ? '' : 'text-amber-700 dark:text-amber-400'}`}>{s.value}</dd>
          </div>
        ))}
      </dl>

      {problems.length ? (
        <div>
          <h3 className="mb-2">What blocks the sign-off</h3>
          <ul className="list-disc space-y-1 pl-5 text-sm">{problems.slice(0, 12).map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      ) : null}

      {q.acceptance.length ? (
        <div>
          <h3 className="mb-2">Acceptance criteria</h3>
          <ul className="panel divide-y divide-line overflow-hidden text-sm dark:divide-line-dark">
            {q.acceptance.map((a) => (
              <li key={a.acId} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 px-4 py-2">
                <span><Mono>{a.acId}</Mono> <span className="muted">covered by {a.coveredBy.length} task{a.coveredBy.length === 1 ? '' : 's'}</span></span>
                <span className={a.proven ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}>{a.proven ? 'proven' : 'not proven'}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div>
        <h3 className="mb-2">Bug reports</h3>
        {q.bugs.length === 0 ? <p className="muted text-sm">No open bugs.</p> : (
          <ul className="panel divide-y divide-line overflow-hidden text-sm dark:divide-line-dark">
            {q.bugs.map((b) => (
              <li key={b.id} className="px-4 py-2">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                  <span className="font-medium">{b.title}</span>
                  <span className={`text-xs ${SEVERITY_TEXT[b.severity] ?? 'muted'}`}>{b.severity} · {humanize(b.status).toLowerCase()}</span>
                </div>
                <p className="muted text-xs">
                  {b.source === 'finding' ? 'Finding' : b.source === 'gate' ? 'Failing gate' : 'Unproven acceptance criterion'}
                  {b.taskId ? <> · task <Mono>{b.taskId}</Mono></> : null}
                  {b.acceptanceRefs.length ? <> · {b.acceptanceRefs.join(', ')}</> : null}
                  {b.detail ? <> · {b.detail.slice(0, 240)}</> : null}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
