import Link from 'next/link';
import { CoverageTable, GateTable, ProofMatrix, UnknownsList, evLink } from '@/components/evidence/views';
import { BackLink, Badge, Empty, ErrorPanel, KeyValues, Level, Mono, PageHeader, Section, Time } from '@/components/ui';
import { settle } from '@/lib/errors';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Evidence bundle' };

export default async function TaskEvidence({ params }: { params: Promise<{ taskId: string }> }) {
  const { taskId } = await params;
  const client = await api();
  const [b, task] = await Promise.all([settle(client.tasks.evidenceBundle.query({ id: taskId })), settle(client.tasks.get.query({ id: taskId }))]);
  const header = <><BackLink href={task.ok ? `/evidence?workItemId=${encodeURIComponent(task.data.workItemId)}` : '/evidence'} label="Evidence" /><PageHeader title="Evidence bundle" subtitle={<>task <Link href={`/tasks/${encodeURIComponent(taskId)}`} className="mono">{taskId}</Link>{task.ok ? <> · {task.data.title} · <Link href={`/evidence?workItemId=${encodeURIComponent(task.data.workItemId)}`}>work item traceability</Link></> : null}</>} /></>;
  if (!b.ok) return <>{header}<ErrorPanel error={b.error} context="tasks.evidenceBundle" /></>;
  const d = b.data;
  return (
    <>
      {header}
      <div className="space-y-6">
        <Section id="h-sum" title="Summary">
          <KeyValues items={[
            ['Overall', <Badge key="o" value={d.overallStatus} />],
            ['Tier', <Level key="t" value={d.tier} />],
            ['Spec', d.specId ? `${d.specId} v${d.specVersion}` : '-'],
            ['Commit', <Mono key="c">{d.commitSha}</Mono>],
            ['Runtime', [d.runtime.agent, d.runtime.model, d.runtime.harnessVersion && `harness ${d.runtime.harnessVersion}`, d.runtime.adapterVersion && `adapter ${d.runtime.adapterVersion}`].filter(Boolean).join(' · ') || '-'],
            ['Context digest', d.runtime.contextDigest ? <Mono key="cd">{d.runtime.contextDigest}</Mono> : '-'],
            ['Bundle hash', <Mono key="bh">{d.bundleHash}</Mono>],
            ['Generated', <Time key="g" iso={d.generatedAt} />],
          ]} />
          {d.reasons.length ? <><h3 className="mb-1 mt-4">Why not verified</h3><ul className="list-disc pl-5 text-sm">{d.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul></> : null}
        </Section>
        <Section id="h-acp" title="Acceptance criteria × proof level"><ProofMatrix acs={d.acceptanceCriteria} /></Section>
        <Section id="h-g" title="Gates G0–G6 / GD"><GateTable gates={d.qualityGates} tier={d.tier} /></Section>
        <div className="grid gap-6 lg:grid-cols-2">
          <Section id="h-u" title="Unknowns"><UnknownsList unknowns={d.unknowns} /></Section>
          <Section id="h-l" title="Known limitations & residual risks">
            {d.knownLimitations.length + d.residualRisks.length === 0 ? <Empty>None declared.</Empty> : (
              <ul className="space-y-1 text-sm">
                {d.knownLimitations.map((l, i) => <li key={i}><span className="mono">{l.code}</span> {l.message} ({evLink(l.evidenceId)})</li>)}
                {d.residualRisks.map((r, i) => <li key={`r${i}`}>Residual: {r}</li>)}
              </ul>
            )}
          </Section>
        </div>
        <Section id="h-cov" title="Coverage ledger"><CoverageTable ledger={d.coverageLedger} /></Section>
        <Section id="h-ap" title="Approvals">
          {d.approvals.length === 0 ? <Empty>No approvals bound.</Empty> : (
            <ul className="space-y-1 text-sm">{d.approvals.map((a) => (
              <li key={a.approvalId} className="flex flex-wrap gap-2"><Mono>{a.approvalId}</Mono> {a.action} <Level value={a.sideEffectClass} /> <Badge value={a.decision ?? 'open'} /> {a.approver ?? ''}{a.secondApprover ? ` + ${a.secondApprover}` : ''}</li>
            ))}</ul>
          )}
        </Section>
      </div>
    </>
  );
}
