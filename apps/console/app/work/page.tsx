import Link from 'next/link';
import { Badge, Empty, ErrorPanel, Level, PageHeader, TableWrap, Time } from '@/components/ui';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { first, firstOf, withParams, type SearchParams } from '@/lib/params';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Work items' };

const STATUSES = ['intake', 'discovery', 'clarifying', 'specified', 'planned', 'in_progress', 'verifying', 'awaiting_approval', 'releasing', 'done', 'rolled_back', 'rejected', 'cancelled'] as const;
const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;

export default async function WorkItems({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const projectId = first(sp.projectId);
  const status = firstOf(sp.status, STATUSES);
  const riskTier = firstOf(sp.riskTier, TIERS);
  const cursor = first(sp.cursor);
  const client = await api();
  const [list, projects] = await Promise.all([
    settle(client.workItems.list.query({ ...(projectId ? { projectId } : {}), ...(status ? { status } : {}), ...(riskTier ? { riskTier } : {}), ...(cursor ? { cursor } : {}), limit: 50 })),
    settle(client.projects.list.query()),
  ]);
  const projectName = new Map(projects.ok ? projects.data.items.map((p) => [p.projectId, p.name]) : []);

  return (
    <>
      <PageHeader title="Work items" actions={<Link href="/work/new" className="btn no-underline hover:no-underline">New work item</Link>} />
      <form className="mb-4 flex flex-wrap items-end gap-3" aria-label="Filter work items">
        <label className="flex flex-col gap-1">Project
          <select name="projectId" defaultValue={projectId ?? ''}>
            <option value="">All</option>
            {projects.ok ? projects.data.items.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>) : null}
          </select>
        </label>
        <label className="flex flex-col gap-1">Status
          <select name="status" defaultValue={status ?? ''}><option value="">All</option>{STATUSES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}</select>
        </label>
        <label className="flex flex-col gap-1">Risk tier
          <select name="riskTier" defaultValue={riskTier ?? ''}><option value="">All</option>{TIERS.map((t) => <option key={t}>{t}</option>)}</select>
        </label>
        <button className="btn-secondary">Filter</button>
      </form>
      {!list.ok ? <ErrorPanel error={list.error} context="workItems.list" /> : list.data.items.length === 0 ? (
        <Empty>No work items match. <Link href="/work/new">Create one</Link>.</Empty>
      ) : (
        <div className="card">
          <TableWrap label="Work items">
            <table className="tbl">
              <thead><tr><th scope="col">Title</th><th scope="col">Kind</th><th scope="col">Status</th><th scope="col">Tier</th><th scope="col">Autonomy</th><th scope="col">Ambiguity</th><th scope="col">Project</th><th scope="col">Updated</th></tr></thead>
              <tbody>
                {list.data.items.map((w) => (
                  <tr key={w.workItemId}>
                    <td><Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="font-medium">{w.title}</Link><div className="mono muted">{w.workItemId}</div></td>
                    <td>{humanize(w.kind)}</td>
                    <td><Badge value={w.status} /></td>
                    <td><Level value={w.riskTier} title={`decided by ${w.riskDecidedBy}`} /></td>
                    <td><Level value={w.autonomy} /></td>
                    <td className="tabular-nums">{w.ambiguityScore === null ? '—' : w.ambiguityScore.toFixed(2)}</td>
                    <td>{projectName.get(w.projectId) ?? <span className="mono">{w.projectId}</span>}</td>
                    <td><Time iso={w.updatedAt} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
          {list.data.nextCursor ? <p className="mt-3 text-sm"><Link href={`/work${withParams(sp, { cursor: list.data.nextCursor })}`}>Next page →</Link></p> : null}
        </div>
      )}
    </>
  );
}
