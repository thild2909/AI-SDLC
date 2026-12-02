import Link from 'next/link';
import { notFound } from 'next/navigation';
import { GateTable, ProofMatrix } from '@/components/evidence/views';
import { EvaluateGatesButton } from '@/components/tasks/evaluate-gates';
import { EventStream } from '@/components/tasks/event-stream';
import { SteerForm } from '@/components/tasks/steer-form';
import { BackLink, Badge, DataBlock, ErrorPanel, KeyValues, Level, Mono, PageHeader, Section, Time } from '@/components/ui';
import { canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { formatUsd } from '@/lib/format';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Task' };

function budgetRow(label: string, spent: number | undefined, budget: number, fmt: (v: number) => string = String) {
  const pct = budget > 0 && spent !== undefined ? Math.min(100, Math.round((spent / budget) * 100)) : null;
  return (
    <div key={label} className="text-sm">
      <div className="flex justify-between"><span>{label}</span><span className="tabular-nums">{spent === undefined ? '-' : fmt(spent)} / {fmt(budget)}</span></div>
      <div className="h-1.5 rounded bg-zinc-200 dark:bg-bubble-dark" role="meter" aria-label={`${label} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? 0}>
        <div className={`h-1.5 rounded ${pct !== null && pct >= 80 ? 'bg-amber-500' : 'bg-indigo-600 dark:bg-indigo-400'}`} style={{ width: `${pct ?? 0}%` }} />
      </div>
    </div>
  );
}

export default async function TaskPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const client = await api();
  const [task, bundle, session] = await Promise.all([settle(client.tasks.get.query({ id })), settle(client.tasks.evidenceBundle.query({ id })), getSession()]);
  if (!task.ok) {
    if (task.error.code === 'NOT_FOUND') notFound();
    return <><BackLink href="/work" label="Work items" /><PageHeader title="Task" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={task.error} context="tasks.get" /></>;
  }
  const t = task.data;
  const writer = canWrite(session);
  return (
    <>
      <BackLink href={`/work/${encodeURIComponent(t.workItemId)}`} label="Work item" />
      <PageHeader title={t.title} subtitle={<><Mono>{t.taskId}</Mono> · node <Mono>{t.nodeId}</Mono> · work item <Link href={`/work/${encodeURIComponent(t.workItemId)}`} className="mono">{t.workItemId}</Link></>} />
      <div className="space-y-6">
        <Section id="h-about" title="What this task does">
          {t.description
            ? <p className="max-w-3xl whitespace-pre-line text-sm leading-relaxed">{t.description}</p>
            : <p className="muted text-sm">No description was recorded for this task (it was planned before task descriptions existed). See its acceptance criteria on the work item.</p>}
          {t.outputContract ? <p className="muted mt-2 text-xs">Produces <Mono>{t.outputContract}</Mono>, which later tasks build against.</p> : null}
        </Section>
        <div className="grid gap-6 lg:grid-cols-2">
          <Section id="h-t" title="Task">
            <KeyValues items={[
              ['Status', <span key="s"><Badge value={t.status} /> <Badge value={t.verificationStatus} /></span>],
              ['Role / kind', `${t.role ?? '-'} / ${t.nodeKind}`],
              ['Side effect', <Level key="se" value={t.sideEffectClass} />],
              ['Proof level', <Level key="p" value={t.proofLevel} />],
              ['Attempt', `${t.attempt} of ${t.maxAttempts}`],
              ['Lease', t.lease ? <span key="l">{t.lease.holder} · token {t.lease.fencingToken} · expires <Time iso={t.lease.expiresAt} /></span> : 'none'],
              ['Fencing token', t.fencingToken ?? '-'],
              ['Depends on', t.dependsOn.length ? t.dependsOn.join(', ') : '-'],
              ['Acceptance refs', t.acceptanceRefs.length ? t.acceptanceRefs.join(', ') : '-'],
              ['Ownership', t.ownershipPaths.length ? <Mono key="o">{t.ownershipPaths.join(' ')}</Mono> : '-'],
              ['Updated', <Time key="u" iso={t.updatedAt} />],
            ]} />
          </Section>
          <Section id="h-b" title="Budget">
            <div className="space-y-3">
              {budgetRow('Tokens', t.spent.tokens, t.budget.tokens)}
              {budgetRow('USD', t.spent.usd, t.budget.usd, formatUsd)}
              {budgetRow('Wall clock (s)', t.spent.wallClockSec, t.budget.wallClockSec)}
              {budgetRow('Tool calls', t.spent.toolCalls, t.budget.toolCalls)}
            </div>
            {t.gateSummary ? <div className="mt-4"><DataBlock label="Gate summary (completion token input)" value={t.gateSummary} /></div> : null}
          </Section>
        </div>

        <Section id="h-ev" title="Events" actions={<Link href={`/audit?executionId=${encodeURIComponent(t.taskId)}`} className="text-sm">Reconstruct in audit →</Link>}>
          <EventStream taskId={t.taskId} />
        </Section>

        {writer ? <Section id="h-steer" title="Steer"><SteerForm taskId={t.taskId} disabled={['completed', 'cancelled', 'failed'].includes(t.status)} /></Section> : null}

        <Section id="h-bundle" title="Evidence bundle" actions={<div className="flex flex-wrap items-center gap-3">{writer ? <EvaluateGatesButton taskId={t.taskId} /> : null}<Link href={`/evidence/${encodeURIComponent(t.taskId)}`} className="text-sm">Open in evidence explorer →</Link></div>}>
          {!bundle.ok ? <ErrorPanel error={bundle.error} context="tasks.evidenceBundle" /> : (
            <div className="space-y-4">
              <p className="text-sm"><Badge value={bundle.data.overallStatus} /> · tier <Level value={bundle.data.tier} /> · commit <Mono>{bundle.data.commitSha.slice(0, 12)}</Mono> · bundle <Mono>{bundle.data.bundleHash.slice(0, 16)}…</Mono></p>
              {bundle.data.reasons.length ? <ul className="list-disc pl-5 text-sm text-amber-800 dark:text-amber-300">{bundle.data.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul> : null}
              <ProofMatrix acs={bundle.data.acceptanceCriteria} />
              <GateTable gates={bundle.data.qualityGates} tier={bundle.data.tier} />
            </div>
          )}
        </Section>
      </div>
    </>
  );
}
