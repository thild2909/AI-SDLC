import Link from 'next/link';
import { notFound } from 'next/navigation';
import { LogViewer } from '@/components/deployments/live';
import { Badge, DataBlock, ErrorPanel, KeyValues, Mono, PageHeader, Section, Time } from '@/components/ui';
import { deployTone, duration } from '@/lib/deployments';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Deployment run' };

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const client = await api();
  const res = await settle(client.deployments.deployments.get.query({ id }));
  if (!res.ok) {
    if (res.error.code === 'NOT_FOUND') notFound();
    return <><PageHeader title="Deployment run" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={res.error} context="deployments.deployments.get" /></>;
  }
  const d = res.data;
  return (
    <>
      <p className="mb-2 text-sm"><Link href={`/deployments/releases/${encodeURIComponent(d.releaseId)}`}>← Release {d.releaseVersion}</Link></p>
      <PageHeader title={<>{humanize(d.kind)} <span className="font-mono">{d.version}</span> → {d.environmentName}</>} subtitle={<><Badge value={d.status} tone={deployTone(d.status)} /> <Mono>{d.deploymentId}</Mono></>} />
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Section title="Log" id="log"><LogViewer deploymentId={d.deploymentId} status={d.status} /></Section>
        </div>
        <div className="space-y-6">
          <Section title="Run" id="run">
            <KeyValues items={[
              ['Release', <Link key="r" href={`/deployments/releases/${encodeURIComponent(d.releaseId)}`}>{d.releaseVersion}{d.releaseTitle ? ` · ${d.releaseTitle}` : ''}</Link>],
              ['Environment', `${d.environmentName}${d.environmentKind ? ` (${d.environmentKind})` : ''}`],
              ['Driver', <Mono key="d">{d.driver}</Mono>],
              ['Requested by', d.requestedBy],
              ['Approvals', d.kind === 'deploy' ? (d.requiredApprovals ? `${d.requiredApprovals} required` : 'approved by rule') : '—'],
              ['Created', <Time key="c" iso={d.createdAt} />], ['Started', <Time key="s" iso={d.startedAt} />], ['Finished', <Time key="f" iso={d.finishedAt} />],
              ['Duration', duration(d.startedAt, d.finishedAt)],
              ['Workflow', d.workflowId ? <Mono key="w">{d.workflowId}</Mono> : '—'],
              ['Error', d.error ?? '—'],
            ]} />
          </Section>
          <Section title="Verification" id="verification">
            {Object.keys(d.verification).length === 0 ? <p className="muted text-sm">No verification recorded.</p> : (
              <ul className="space-y-1 text-sm">{Object.entries(d.verification).map(([k, v]) => <li key={k}><Badge value={v.passed ? 'passed' : 'failed'} label={k} /> {humanize(v.method)} — {v.summary} <Link href={`/evidence/record/${encodeURIComponent(v.evidenceId)}`} className="mono">evidence</Link></li>)}</ul>
            )}
          </Section>
          <Section title="Rollback plan" id="plan">
            {d.rollbackPlan ? <><p className="text-sm">Strategy: <strong>{humanize(d.rollbackPlan.strategy)}</strong>{d.rollbackPlan.toVersion ? ` → ${d.rollbackPlan.toVersion}` : ''}</p><ol className="ml-5 list-decimal text-sm">{d.rollbackPlan.steps.map((s, i) => <li key={i}>{s}</li>)}</ol></> : <p className="muted text-sm">Not computed yet (computed by the pre-checks).</p>}
            {d.rollback ? <div className="mt-3"><DataBlock value={{ rollbackId: d.rollback.rollbackId, trigger: d.rollback.trigger, status: d.rollback.status, reason: d.rollback.reason, error: d.rollback.error, at: d.rollback.createdAt }} label="Rollback record" /></div> : null}
          </Section>
        </div>
      </div>
    </>
  );
}
