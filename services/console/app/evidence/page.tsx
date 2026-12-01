import Link from 'next/link';
import { TraceabilityTable } from '@/components/evidence/views';
import { Badge, Empty, ErrorPanel, Level, Mono, PageHeader, Section, TableWrap } from '@/components/ui';
import { settle } from '@/lib/errors';
import { first, type SearchParams } from '@/lib/params';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Evidence' };

export default async function EvidenceIndex({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const workItemId = first(sp.workItemId);
  const client = await api();
  return (
    <>
      <PageHeader title="Evidence explorer" subtitle="AC × proof level, gates G0–G6/GD, unknowns, coverage (with explicit unexamined cells) and traceability." />
      <form className="mb-6 flex flex-wrap items-end gap-3" action="/evidence" aria-label="Open">
        <label className="flex flex-col gap-1">Work item id <input name="workItemId" defaultValue={workItemId} className="font-mono" /></label>
        <button className="btn-secondary">Show traceability</button>
      </form>
      {workItemId ? <WorkItemEvidence id={workItemId} client={client} /> : <RecentWorkItems client={client} />}
    </>
  );
}

async function RecentWorkItems({ client }: { client: Awaited<ReturnType<typeof api>> }) {
  const list = await settle(client.workItems.list.query({ limit: 25 }));
  if (!list.ok) return <ErrorPanel error={list.error} context="workItems.list" />;
  if (!list.data.items.length) return <Empty>No work items yet.</Empty>;
  return (
    <Section id="h-recent" title="Pick a work item">
      <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
        {list.data.items.map((w) => (
          <li key={w.workItemId} className="flex flex-wrap items-center gap-2 py-2">
            <Link href={`/evidence?workItemId=${encodeURIComponent(w.workItemId)}`} className="font-medium">{w.title}</Link>
            <Badge value={w.status} /><Level value={w.riskTier} /><span className="mono muted">{w.workItemId}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

async function WorkItemEvidence({ id, client }: { id: string; client: Awaited<ReturnType<typeof api>> }) {
  const [wi, trace] = await Promise.all([settle(client.workItems.get.query({ id })), settle(client.workItems.traceability.query({ id }))]);
  if (!wi.ok) return <ErrorPanel error={wi.error} context="workItems.get" />;
  return (
    <div className="space-y-6">
      <Section id="h-wi" title={<>{wi.data.title} <Badge value={wi.data.status} /> <Level value={wi.data.riskTier} /></>} actions={<Link href={`/work/${encodeURIComponent(id)}`} className="text-sm">Work item →</Link>}>
        {wi.data.tasks.length === 0 ? <Empty>No tasks — no task bundles yet.</Empty> : (
          <TableWrap label="Task bundles">
            <table className="tbl">
              <thead><tr><th scope="col">Task</th><th scope="col">Status</th><th scope="col">Verification</th><th scope="col">Proof</th></tr></thead>
              <tbody>{wi.data.tasks.map((t) => (
                <tr key={t.taskId}>
                  <td><Link href={`/evidence/${encodeURIComponent(t.taskId)}`}>{t.title}</Link> <Mono>{t.taskId}</Mono></td>
                  <td><Badge value={t.status} /></td><td><Badge value={t.verificationStatus} /></td><td><Level value={t.proofLevel} /></td>
                </tr>
              ))}</tbody>
            </table>
          </TableWrap>
        )}
      </Section>
      <Section id="h-trace" title="Traceability (AC → task → commit → test → evidence → approval → release)">
        {!trace.ok ? <ErrorPanel error={trace.error} context="workItems.traceability" /> : (
          <>
            <p className="muted mb-2 text-xs">Spec {trace.data.specId ?? '—'}{trace.data.specVersion ? ` v${trace.data.specVersion}` : ''}</p>
            <TraceabilityTable rows={trace.data.rows} />
          </>
        )}
      </Section>
    </div>
  );
}
