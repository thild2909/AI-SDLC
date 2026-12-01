import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DiffViewer } from '@/components/reviews/diff-viewer';
import { FindingsPanel } from '@/components/reviews/findings-panel';
import { ReviewActions } from '@/components/reviews/review-actions';
import { Badge, Empty, ErrorPanel, KeyValues, Level, Mono, Notice, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { settle } from '@/lib/errors';
import { first, withParams, type SearchParams } from '@/lib/params';
import { approvalSummary, DETAIL_TABS, detailTab, matrixCell, principalLabel, securityRows, type DetailTab, type ReviewDetail } from '@/lib/reviews';
import { api, type ServerApi } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Change set' };

const TAB_LABEL: Record<DetailTab, string> = { diff: 'Diff', findings: 'AI findings', traceability: 'Traceability', security: 'Security & docs', activity: 'Activity' };

export default async function ChangeSetPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const sp = await searchParams;
  const tab = detailTab(sp);
  const rev = Number(first(sp.rev));
  const client = await api();
  const r = await settle(client.reviews.get.query({ id, ...(Number.isInteger(rev) && rev > 0 ? { revision: rev } : {}) }));
  if (!r.ok) {
    if (r.error.code === 'NOT_FOUND') notFound();
    return <><PageHeader title="Change set" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={r.error} context="reviews.get" /></>;
  }
  const d = r.data;
  const cs = d.changeSet;
  const viewingOld = d.revision.revision !== cs.currentRevision;
  return (
    <>
      <PageHeader title={cs.title}
        subtitle={<span className="flex flex-wrap items-center gap-2"><Badge value={cs.status} /><Level value={cs.riskTier} /><Mono>{cs.changeSetId}</Mono>
          <span>by {principalLabel(cs.author)}</span>{cs.url ? <a href={cs.url} rel="noreferrer noopener" target="_blank">{cs.sourceRef}</a> : <span className="muted">{cs.sourceRef}</span>}</span>}
        actions={<Link href="/reviews" className="btn-ghost">← All change sets</Link>} />
      <div className="mb-6 grid gap-4 lg:grid-cols-[1fr_minmax(18rem,26rem)]">
        <Section id="h-summary" title="Summary">
          <KeyValues items={[
            ['Approval', <span key="a"><Badge value={d.approval.state === 'pending' ? 'pending' : d.approval.state} /> {approvalSummary(d.approval)}</span>],
            ['Revision', <span key="r">r{d.revision.revision} of {d.revisions.length}{viewingOld ? ' (not current)' : ''} · <span className="mono">+{d.revision.stats.additions} −{d.revision.stats.deletions}</span> in {d.revision.stats.files} file(s)</span>],
            ['Task', cs.taskId ? <span key="t"><Link href={`/evidence/${encodeURIComponent(cs.taskId)}`}><Mono>{cs.taskId}</Mono></Link>{cs.workItemId ? <> · <Link href={`/work/${encodeURIComponent(cs.workItemId)}`}>work item</Link></> : null}</span> : <span className="muted">not linked (gates are per task)</span>],
            ['Commits', <span key="c" className="mono">{d.revision.baseCommit ?? cs.baseCommit ?? '—'} → {cs.headCommit ?? 'workspace'}</span>],
            ['Open threads', String(d.threads.filter((t) => t.status === 'open').length)],
          ]} />
          {d.revision.limitations.length ? <div className="mt-2"><Notice tone="warn">{d.revision.limitations.join(' · ')}</Notice></div> : null}
          {d.approval.reasons.length && d.approval.state !== 'approved' ? <ul className="muted mt-2 list-disc pl-5 text-xs">{d.approval.reasons.map((x) => <li key={x}>{x}</li>)}</ul> : null}
        </Section>
        <Section id="h-decide" title="Review">
          {viewingOld ? <Notice tone="info">You are viewing revision {d.revision.revision}. <Link href={`/reviews/${encodeURIComponent(id)}${withParams(sp, { rev: undefined })}`}>Go to the current revision</Link> to review.</Notice> : <ReviewActions detail={d} />}
        </Section>
      </div>
      <nav aria-label="Change set sections" className="mb-4 flex flex-wrap gap-2 border-b border-zinc-200 pb-2 dark:border-zinc-800">
        {DETAIL_TABS.map((t) => (
          <Link key={t} href={`/reviews/${encodeURIComponent(id)}${withParams(sp, { tab: t === 'diff' ? undefined : t })}`} aria-current={tab === t ? 'page' : undefined}
            className={`rounded-md px-3 py-1.5 text-sm no-underline ${tab === t ? 'bg-indigo-600 text-white dark:bg-indigo-500' : 'bg-white ring-1 ring-zinc-300 dark:bg-zinc-900 dark:ring-zinc-700'}`}>
            {TAB_LABEL[t]}{t === 'findings' && d.findings.filter((f) => f.status === 'open').length ? ` (${d.findings.filter((f) => f.status === 'open').length})` : ''}
          </Link>
        ))}
      </nav>
      {tab === 'diff' ? <DiffViewer changeSetId={id} revision={d.revision.revision} files={d.files} threads={d.threads} canComment={d.permissions.canComment && !viewingOld} /> : null}
      {tab === 'findings' ? <FindingsPanel detail={d} canApply={d.permissions.canApplyFindings} canConfirm={d.permissions.canConfirmProposals} /> : null}
      {tab === 'traceability' ? <TraceabilityTab client={client} id={id} /> : null}
      {tab === 'security' ? <SecurityTab client={client} id={id} /> : null}
      {tab === 'activity' ? <ActivityTab d={d} id={id} sp={sp} /> : null}
    </>
  );
}

async function TraceabilityTab({ client, id }: { client: ServerApi; id: string }) {
  const t = await settle(client.reviews.traceability.query({ id }));
  if (!t.ok) return <ErrorPanel error={t.error} context="reviews.traceability" />;
  if (!t.data.taskId) return <Empty>This change set is not linked to a task, so it has no acceptance criteria to trace.</Empty>;
  return (
    <div className="space-y-4">
      <Section id="h-matrix" title={<>Acceptance criteria × proof level <span className="muted text-sm font-normal">(task {t.data.taskId}, tier {t.data.tier})</span></>}>
        {t.data.rows.length === 0 ? <Empty>The task has no acceptance criteria.</Empty> : (
          <TableWrap label="AC by proof level">
            <table className="tbl">
              <thead><tr><th scope="col">AC</th><th scope="col">Result</th>{t.data.levels.map((l) => <th key={l} scope="col" className="text-center">{l}</th>)}<th scope="col">Required</th><th scope="col">Evidence</th></tr></thead>
              <tbody>{t.data.rows.map((row) => (
                <tr key={row.acId}>
                  <th scope="row" className="text-left font-medium">{row.acId}<div className="muted text-xs font-normal">{row.statement}</div></th>
                  <td><Badge value={row.result} /></td>
                  {t.data.levels.map((l) => <td key={l} className="text-center mono" aria-label={`${row.acId} ${l}: ${matrixCell(row.cells, l)}`}>{matrixCell(row.cells, l)}</td>)}
                  <td><Level value={row.requiredProofLevel} /> <span className="muted text-xs">has {row.proofLevel}</span></td>
                  <td className="text-xs">{row.evidence.length ? row.evidence.map((e) => (
                    <div key={e.evidenceId}><Link href={`/evidence/record/${encodeURIComponent(e.evidenceId)}`} className="mono">{e.method}</Link> <Badge value={e.result} /> <Level value={e.proofLevel} /></div>
                  )) : <span className="muted">unexamined</span>}</td>
                </tr>
              ))}</tbody>
            </table>
          </TableWrap>
        )}
        {t.data.reasons.length ? <ul className="muted mt-2 list-disc pl-5 text-xs">{t.data.reasons.slice(0, 12).map((x) => <li key={x}>{x}</li>)}</ul> : null}
      </Section>
      <Section id="h-gates" title="Task gates">
        {Object.keys(t.data.gates).length === 0 ? <Empty>No gate has been evaluated for this task yet.</Empty> : (
          <ul className="space-y-1 text-sm">{Object.entries(t.data.gates).map(([g, v]) => <li key={g}><strong className="mono">{g}</strong> <Badge value={v.status} /> <span className="muted text-xs">{v.reasons.slice(0, 3).join(' · ')}</span></li>)}</ul>
        )}
      </Section>
    </div>
  );
}

async function SecurityTab({ client, id }: { client: ServerApi; id: string }) {
  const s = await settle(client.reviews.security.query({ id }));
  if (!s.ok) return <ErrorPanel error={s.error} context="reviews.security" />;
  const rows = securityRows(s.data.checks);
  return (
    <div className="space-y-4">
      <Section id="h-sec" title={<>Security & docs evidence <span className="muted text-sm font-normal">(revision r{s.data.revision})</span></>}>
        {s.data.missing.length ? <div className="mb-3"><Notice tone="warn">Not run for this revision: {s.data.missing.join(', ')} — gates needing them stay blocked (not run ≠ passed).</Notice></div> : null}
        {!s.data.taskId ? <div className="mb-3"><Notice tone="info">Not linked to a task: results are recorded but not bound to task gates.</Notice></div> : null}
        <TableWrap label="Security checks">
          <table className="tbl">
            <thead><tr><th scope="col">Check</th><th scope="col">Gate</th><th scope="col">Result</th><th scope="col">Coverage</th><th scope="col">Findings</th><th scope="col">Evidence</th><th scope="col">Summary</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.method}>
                <th scope="row" className="mono text-left">{r.method}</th><td className="mono">{r.gate}</td><td><Badge value={r.result} /></td>
                <td className="mono text-xs">{r.check ? `${r.check.examined}/${r.check.total}` : '—'}</td>
                <td>{r.check ? r.check.findingsCount : '—'}</td>
                <td className="text-xs">{r.check?.evidenceId ? <Link href={`/evidence/record/${encodeURIComponent(r.check.evidenceId)}`} className="mono">{r.check.evidenceId.slice(0, 16)}… v{r.check.evidenceVersion}</Link> : <span className="muted">none</span>}</td>
                <td className="text-xs">{r.check?.summary ?? ''}</td>
              </tr>
            ))}</tbody>
          </table>
        </TableWrap>
      </Section>
      <Section id="h-secf" title="Security findings">
        {s.data.findings.length === 0 ? <Empty>No security findings on this revision.</Empty> : (
          <ul className="space-y-1 text-sm">{s.data.findings.map((f) => (
            <li key={f.findingId}><Badge value={f.severity === 'critical' || f.severity === 'high' ? 'failed' : 'warn'} label={f.severity} /> <span className="mono">{f.ruleId}</span> — {f.title} <span className="mono muted">{f.filePath}{f.line ? `:${f.line}` : ''}</span></li>
          ))}</ul>
        )}
      </Section>
    </div>
  );
}

function ActivityTab({ d, id, sp }: { d: ReviewDetail; id: string; sp: SearchParams }) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Section id="h-dec" title="Decisions">
        {d.decisions.length === 0 ? <Empty>No review decisions yet.</Empty> : (
          <ol className="space-y-2 text-sm">{[...d.decisions].reverse().map((x) => (
            <li key={x.decisionId}><Badge value={x.decision === 'approve' ? 'approved' : x.decision === 'request_changes' ? 'failed' : 'info'} label={x.decision.replace('_', ' ')} /> <strong>{principalLabel(x.reviewer)}</strong> on r{x.revision} · <Time iso={x.createdAt} />{x.body ? <p className="mt-0.5 whitespace-pre-wrap">{x.body}</p> : null}</li>
          ))}</ol>
        )}
      </Section>
      <Section id="h-revs" title="Revisions">
        <ol className="space-y-1 text-sm">{[...d.revisions].reverse().map((r) => (
          <li key={r.revision}>
            <Link href={`/reviews/${encodeURIComponent(id)}${withParams(sp, { rev: String(r.revision), tab: undefined })}`}>r{r.revision}</Link> <Badge value={r.status} /> <span className="muted">{r.kind}</span> · <span className="mono">+{r.stats.additions} −{r.stats.deletions}</span> · {principalLabel(r.createdBy)} · <Time iso={r.createdAt} />
          </li>
        ))}</ol>
      </Section>
      <Section id="h-runs" title="Code Review Agent runs" className="lg:col-span-2">
        {d.runs.length === 0 ? <Empty>The Code Review Agent has not run yet.</Empty> : (
          <TableWrap label="Analysis runs">
            <table className="tbl"><thead><tr><th scope="col">Run</th><th scope="col">Rev</th><th scope="col">Status</th><th scope="col">LLM</th><th scope="col">Analyzers</th><th scope="col">By</th><th scope="col">At</th></tr></thead>
              <tbody>{d.runs.map((r) => (
                <tr key={r.runId}><td className="mono">{r.runId}</td><td>r{r.revision}</td><td><Badge value={r.status} /></td><td><Badge value={r.llmStatus === 'completed' ? 'passed' : r.llmStatus} label={r.llmStatus} /></td>
                  <td className="text-xs">{r.analyzers.join(', ')}</td><td className="text-xs">{principalLabel(r.requestedBy)}</td><td><Time iso={r.completedAt} /></td></tr>
              ))}</tbody>
            </table>
          </TableWrap>
        )}
      </Section>
    </div>
  );
}
