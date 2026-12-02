import { Eye, FlaskConical, Gauge, ScanSearch, ShieldCheck, TestTubes } from 'lucide-react';
import Link from 'next/link';
import { ModuleHeader, RelatedLinks } from '@/components/module-page';
import { Badge, Empty, ErrorPanel, Level, Mono, Panel, StatTile, TableWrap, Time } from '@/components/ui';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { api } from '@/lib/server/trpc';
import { categorySummaries, pickEvidenceIds, qaEvidenceRows, type CategoryStatus, type EvidenceCategory, type EvidenceLike } from '@/lib/testing';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Testing & QA' };

/** Work items whose QA report is loaded (one report each) and evidence records looked up (one call each). */
const MAX_REPORTS = 15;
const MAX_EVIDENCE = 80;
const ico = (I: typeof Gauge) => <I className="size-[18px]" strokeWidth={1.75} aria-hidden />;
const CAT_ICON: Record<EvidenceCategory, typeof Gauge> = { tests: TestTubes, static: ScanSearch, security: ShieldCheck, visual: Eye, perf: Gauge };
const STATUS_HINT: Record<CategoryStatus, string> = { passed: 'all passed', failed: 'failures', incomplete: 'some not run / skipped', none: 'unexamined' };

export default async function Testing() {
  const client = await api();
  const [verifying, awaiting, released] = await Promise.all([
    settle(client.workItems.list.query({ status: 'verifying', limit: 50 })),
    settle(client.workItems.list.query({ status: 'awaiting_approval', limit: 50 })),
    settle(client.workItems.list.query({ status: 'done', limit: 10 })),
  ]);
  const items = [verifying, awaiting, released].flatMap((r) => (r.ok ? r.data.items : [])).slice(0, MAX_REPORTS);
  // QA report per work item (tasks, gates, AC proof, bugs) — the same report GQ evaluates
  const reports = await Promise.all(items.map(async (w) => ({ w, r: await settle(client.workItems.qaReport.query({ id: w.workItemId })) })));
  const okReports = reports.flatMap(({ w, r }) => (r.ok ? [{ w, report: r.data }] : []));
  const pick = pickEvidenceIds(okReports.map(({ w, report }) => ({ workItemId: w.workItemId, evidenceIds: report.evidenceIds })), MAX_EVIDENCE);
  const evidenceGroups = await Promise.all(okReports.map(async ({ w }) => {
    const ids = pick.get(w.workItemId) ?? [];
    const recs = await Promise.all(ids.map((id) => settle(client.evidence.get.query({ id }))));
    return { workItemId: w.workItemId, title: w.title, evidence: recs.flatMap((x) => (x.ok ? [x.data as unknown as EvidenceLike] : [])) };
  }));
  const rows = qaEvidenceRows(evidenceGroups);
  const cats = categorySummaries(rows);
  const truncated = okReports.reduce((n, { report }) => n + new Set(report.evidenceIds).size, 0) > MAX_EVIDENCE;

  return (
    <>
      <ModuleHeader layer="Engineering Workspace" title="Testing, QA & Verification" Icon={FlaskConical}
        subtitle="Every result is tied back to its requirement, not just a green CI run." />

      <section className="mb-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-5" aria-label="QA evidence by kind">
        {cats.map((c) => (
          <StatTile key={c.id} label={c.label} icon={ico(CAT_ICON[c.id])}
            value={c.total ? `${c.passed}/${c.total}` : '-'}
            hint={c.total ? `${STATUS_HINT[c.status]}${c.failed ? ` · ${c.failed} failed` : ''}${c.notAPass ? ` · ${c.notAPass} not run` : ''}` : STATUS_HINT.none} />
        ))}
      </section>

      <Panel id="h-qa" title="QA reports" flush className="mb-8"
        description="Per work item in verification, awaiting approval or recently done: AC proof, tier gates, verifier and open bugs (platform QA report).">
        {items.length === 0 ? <div className="p-5"><Empty>No work item is being verified, awaiting approval or recently done.</Empty></div> : (
          <TableWrap label="QA reports"><table className="tbl">
            <thead><tr><th scope="col">Work item</th><th scope="col">Tier</th><th scope="col">Status</th><th scope="col">Verdict</th><th scope="col" className="text-right">ACs proven</th><th scope="col">Gates</th><th scope="col">Verifier</th><th scope="col" className="text-right">Open bugs</th></tr></thead>
            <tbody>{reports.map(({ w, r }) => (
              <tr key={w.workItemId}>
                <td><Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="font-medium">{w.title}</Link><span className="muted block text-xs">{humanize(w.kind)} · <Time iso={w.updatedAt} /></span></td>
                <td><Level value={w.riskTier} /></td><td><Badge value={w.status} /></td>
                {!r.ok ? <td colSpan={5} className="text-xs text-red-700 dark:text-red-300">QA report unavailable: {r.error.message}</td> : <>
                  <td><Badge value={r.data.verdict} /></td>
                  <td className="text-right tabular-nums">{r.data.totals.proven}/{r.data.totals.acceptance}</td>
                  <td className="text-xs">{gateSummary(r.data.tasks)}</td>
                  <td><Badge value={r.data.verifier.status} /></td>
                  <td className={`text-right tabular-nums ${r.data.totals.blockingBugs ? 'text-red-700 dark:text-red-300' : ''}`}>{r.data.totals.openBugs}{r.data.totals.blockingBugs ? <span className="block text-xs">{r.data.totals.blockingBugs} blocking</span> : null}</td>
                </>}
              </tr>
            ))}</tbody>
          </table></TableWrap>
        )}
      </Panel>

      <Panel id="h-ev" title="Test, security, visual and performance evidence" flush className="mb-8"
        description={<>Evidence records behind those reports, newest first. Skipped / not run is never shown as passed.{truncated ? ` Showing the first ${MAX_EVIDENCE} records.` : ''}</>}>
        {rows.length === 0 ? <div className="p-5"><Empty>No test, scan, visual or performance evidence recorded for these work items yet.</Empty></div> : (
          <TableWrap label="QA evidence"><table className="tbl">
            <thead><tr><th scope="col">Kind</th><th scope="col">Method</th><th scope="col">Result</th><th scope="col">Work item</th><th scope="col">Summary</th><th scope="col">Commit</th><th scope="col">Recorded</th></tr></thead>
            <tbody>{rows.map((e) => (
              <tr key={e.evidenceId}>
                <td className="text-xs">{cats.find((c) => c.id === e.category)?.label}</td>
                <td><Link href={`/evidence/record/${encodeURIComponent(e.evidenceId)}`}><Mono>{e.method}</Mono></Link></td>
                <td><Badge value={e.result} /></td>
                <td className="max-w-[14rem] text-xs"><Link href={`/work/${encodeURIComponent(e.workItemId)}`}>{e.workItemTitle}</Link></td>
                <td className="max-w-[24rem] text-xs">{e.summary || <span className="muted">-</span>}{e.coverage && e.coverage.status !== 'complete' ? <span className="muted block">coverage {e.coverage.status}{e.coverage.total ? ` (${e.coverage.examined ?? 0}/${e.coverage.total})` : ''}</span> : null}</td>
                <td className="text-xs">{e.environment?.commit ? <Mono>{e.environment.commit.slice(0, 10)}</Mono> : <span className="muted">-</span>}</td>
                <td><Time iso={e.createdAt} /></td>
              </tr>
            ))}</tbody>
          </table></TableWrap>
        )}
      </Panel>

      <RelatedLinks links={[
        { href: '/evidence', label: 'Evidence explorer', detail: 'Traceability, gates, coverage ledger, unknowns' },
        { href: '/inbox?kind=approval', label: 'Approvals', detail: 'Verified packages awaiting sign-off' },
      ]} />
    </>
  );
}

/** "G2 ✓ G3 ✗ …" over the tasks' latest required gates: worst status per gate. */
function gateSummary(tasks: ReadonlyArray<{ gates: ReadonlyArray<{ gate: string; status: string }> }>) {
  const rank: Record<string, number> = { failed: 0, blocked: 1, missing: 2, pending: 3, waived: 4, passed: 5 };
  const worst = new Map<string, string>();
  for (const t of tasks) for (const g of t.gates) {
    const cur = worst.get(g.gate);
    if (cur === undefined || (rank[g.status] ?? 2) < (rank[cur] ?? 2)) worst.set(g.gate, g.status);
  }
  if (!worst.size) return <span className="muted">-</span>;
  return <span className="flex flex-wrap gap-1">{[...worst.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([g, s]) => <Badge key={g} value={s} label={`${g} ${s.replace('_', ' ')}`} />)}</span>;
}
