import { CheckSquare, FlaskConical, Gauge, ShieldCheck, TestTubes } from 'lucide-react';
import Link from 'next/link';
import { CapabilityGrid, ModuleHeader, RelatedLinks } from '@/components/module-page';
import { Badge, Empty, ErrorPanel, Level, TableWrap, Time } from '@/components/ui';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Testing & QA' };

export default async function Testing() {
  const client = await api();
  const [verifying, awaiting] = await Promise.all([
    settle(client.workItems.list.query({ status: 'verifying', limit: 50 })),
    settle(client.workItems.list.query({ status: 'awaiting_approval', limit: 50 })),
  ]);
  return (
    <>
      <ModuleHeader layer="Engineering Workspace" title="Testing, QA & Verification" Icon={FlaskConical}
        subtitle="Every result is tied to the original requirement: acceptance criteria × proof level, quality gates G0–G6 and security evidence — not just a green CI run." />

      <section className="panel mb-8 p-5" aria-labelledby="h-ver">
        <h2 id="h-ver" className="mb-3">In verification</h2>
        {[['Verifying', verifying], ['Awaiting approval', awaiting]].map(([label, r]) => {
          const res = r as typeof verifying;
          return (
            <div key={label as string} className="mb-5 last:mb-0">
              <p className="eyebrow mb-2">{label as string}</p>
              {!res.ok ? <ErrorPanel error={res.error} context="workItems.list" /> : res.data.items.length === 0 ? <Empty>None.</Empty> : (
                <TableWrap label={label as string}>
                  <table className="tbl">
                    <thead><tr><th scope="col">Work item</th><th scope="col">Kind</th><th scope="col">Tier</th><th scope="col">Status</th><th scope="col">Updated</th><th scope="col">Evidence</th></tr></thead>
                    <tbody>
                      {res.data.items.map((w) => (
                        <tr key={w.workItemId}>
                          <td><Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="font-medium">{w.title}</Link></td>
                          <td>{humanize(w.kind)}</td><td><Level value={w.riskTier} /></td><td><Badge value={w.status} /></td><td><Time iso={w.updatedAt} /></td>
                          <td><Link href={`/evidence?workItemId=${encodeURIComponent(w.workItemId)}`}>Traceability</Link></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableWrap>
              )}
            </div>
          );
        })}
      </section>

      <CapabilityGrid title="Planned capabilities" items={[
        { title: 'Test suites', detail: 'Unit, integration, E2E, regression and performance runs per task.', Icon: TestTubes },
        { title: 'Acceptance verification', detail: 'AC × proof-level matrix with unexamined cells made explicit.', Icon: CheckSquare },
        { title: 'Quality gates', detail: 'G0–G6 vs tier requirements; waivers with justification.', Icon: Gauge },
        { title: 'Security evidence', detail: 'SAST, secrets and dependency scans attached to the change.', Icon: ShieldCheck },
      ]} />
      <RelatedLinks links={[
        { href: '/evidence', label: 'Evidence explorer', detail: 'Traceability, gates, coverage ledger, unknowns' },
        { href: '/inbox?kind=approval', label: 'Approvals', detail: 'Verified packages awaiting sign-off' },
      ]} />
    </>
  );
}
