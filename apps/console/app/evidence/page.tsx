import Link from 'next/link';
import { ProofChainRow } from '@/components/evidence/proof-chain';
import { BackLink, ErrorPanel } from '@/components/ui';
import { StageTrack } from '@/components/work/stage-track';
import { settle } from '@/lib/errors';
import { CHAIN_LINKS, chainSummary, expectedChainEnd, shortAcId } from '@/lib/evidence';
import { formatDateTime, formatRelative, humanize } from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import { api } from '@/lib/server/trpc';
import { statusTone } from '@/lib/status';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Evidence' };

type Client = Awaited<ReturnType<typeof api>>;

const TONE_TEXT = { ok: 'text-emerald-700 dark:text-emerald-400', bad: 'text-red-700 dark:text-red-400', warn: 'text-amber-700 dark:text-amber-400', info: '', muted: 'text-zinc-500 dark:text-zinc-400' } as const;
const VERIFICATION_TEXT: Record<string, string> = {
  // platform VerificationStatus: unverified | verifying | verified | failed | stale
  verified: 'Verified', unverified: 'Not verified yet', verifying: 'Checks running', failed: 'Verification failed', stale: 'Out of date: code changed since',
};

export default async function EvidenceIndex({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const workItemId = first(sp.workItemId)?.trim();
  const client = await api();
  return workItemId ? <WorkItemEvidence id={workItemId} client={client} /> : <PickWorkItem client={client} />;
}

async function PickWorkItem({ client }: { client: Client }) {
  const [list, projects] = await Promise.all([settle(client.workItems.list.query({ limit: 50 })), settle(client.projects.list.query())]);
  const projectName = new Map(projects.ok ? projects.data.items.map((p) => [p.projectId, p.name]) : []);
  return (
    <>
      <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1>Evidence</h1>
          <p className="muted mt-1 max-w-[68ch] text-sm">For each acceptance criterion: which task changed the code, which test checked it, what evidence was kept, who approved it and where it shipped. Pick a work item to see its proof.</p>
        </div>
        <form action="/evidence" className="flex items-center gap-2" aria-label="Open by work item id">
          <label className="sr-only" htmlFor="ev-wi">Work item id</label>
          <input id="ev-wi" name="workItemId" placeholder="Open by work item id" className="w-64 font-mono text-xs" required />
          <button className="btn-secondary">Open</button>
        </form>
      </header>
      {!list.ok ? <ErrorPanel error={list.error} context="workItems.list" /> : list.data.items.length === 0 ? (
        <p className="muted rounded-xl border border-dashed border-line px-6 py-10 text-center text-sm dark:border-line-dark">No work items yet. Evidence is collected once agents start working on one.</p>
      ) : (
        <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {list.data.items.map((w) => (
            <li key={w.workItemId} className="group grid items-start gap-x-6 gap-y-2 py-3 sm:grid-cols-[minmax(0,1fr)_12rem_6rem]">
              <div className="min-w-0">
                <Link href={`/evidence?workItemId=${encodeURIComponent(w.workItemId)}`} className="font-medium text-ink no-underline group-hover:underline dark:text-zinc-100">{w.title}</Link>
                <p className="muted text-xs">{projectName.get(w.projectId) ?? w.projectId}</p>
              </div>
              <StageTrack status={w.status} />
              <time dateTime={w.updatedAt} title={formatDateTime(w.updatedAt)} className="text-sm whitespace-nowrap text-zinc-500 sm:text-right dark:text-zinc-400">{formatRelative(w.updatedAt)}</time>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

async function WorkItemEvidence({ id, client }: { id: string; client: Client }) {
  const [wi, trace] = await Promise.all([settle(client.workItems.get.query({ id })), settle(client.workItems.traceability.query({ id }))]);
  const back = <BackLink href="/evidence" label="Evidence" />;
  if (!wi.ok) return <>{back}<h1 className="mb-4">Evidence</h1><ErrorPanel error={wi.error} context="workItems.get" /></>;
  const w = wi.data;
  const spec = trace.ok && trace.data.specId && trace.data.specVersion
    ? await settle(client.specs.version.query({ specId: trace.data.specId, version: trace.data.specVersion })) : null;
  const statement = new Map(spec?.ok ? spec.data.body.acceptanceCriteria.map((a) => [a.acId, a.statement]) : []);
  const upTo = expectedChainEnd(w.status);
  const rows = trace.ok ? trace.data.rows : [];
  const sum = chainSummary(rows, upTo);
  const topBreak = Object.entries(sum.breaks).sort((a, b) => b[1] - a[1])[0];
  const breakLabel = topBreak ? CHAIN_LINKS.find((l) => l.key === topBreak[0])!.label.toLowerCase() : null;

  return (
    <>
      {back}
      <header className="mb-8 flex flex-wrap items-start justify-between gap-x-8 gap-y-3">
        <div className="min-w-0 max-w-3xl">
          <h1 className="text-[28px] leading-tight font-semibold tracking-tight text-balance">{w.title}</h1>
          {trace.ok && rows.length ? (
            <p className="mt-2 text-[15px] text-zinc-600 dark:text-zinc-400">
              {sum.complete} of {sum.total} acceptance criteria are proven as far as this stage requires.
              {sum.unexamined ? <span className="text-amber-700 dark:text-amber-400"> {sum.unexamined} not examined yet.</span> : null}
              {breakLabel && topBreak ? <> Most often the proof stops before the {breakLabel} ({topBreak[1]}).</> : null}
            </p>
          ) : null}
        </div>
        <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="btn-secondary">Open the work item</Link>
      </header>

      <div className="space-y-12">
        <section aria-labelledby="h-chain">
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line pb-2 dark:border-line-dark">
            <h2 id="h-chain" className="text-lg font-semibold">Proof per acceptance criterion</h2>
            {trace.ok && trace.data.specId ? <p className="muted text-sm">Spec version {trace.data.specVersion ?? '?'}{upTo !== 'releases' ? `; approvals and releases are expected later at stage ${humanize(w.status).toLowerCase()}` : ''}</p> : null}
          </div>
          {!trace.ok ? <ErrorPanel error={trace.error} context="workItems.traceability" />
            : rows.length === 0 ? <p className="muted py-6 text-sm">No acceptance criteria yet. Proof is tracked once the specification is approved.</p>
              : <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">{rows.map((r) => <ProofChainRow key={r.acId} row={r} statement={statement.get(shortAcId(r.acId)) ?? null} upTo={upTo} />)}</ul>}
        </section>

        <section aria-labelledby="h-bundles">
          <div className="mb-2 flex items-baseline justify-between gap-4 border-b border-line pb-2 dark:border-line-dark">
            <h2 id="h-bundles" className="text-lg font-semibold">Evidence bundles <span className="muted text-sm font-normal tabular-nums">{w.tasks.length}</span></h2>
            <p className="muted text-sm">One per agent task: gates, proof level, coverage and approvals.</p>
          </div>
          {w.tasks.length === 0 ? <p className="muted py-6 text-sm">No agent tasks yet, so no bundles.</p> : (
            <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {w.tasks.map((t) => {
                const tone = statusTone(t.verificationStatus);
                return (
                  <li key={t.taskId} className="group grid items-baseline gap-x-6 gap-y-1 py-3 sm:grid-cols-[minmax(0,1fr)_11rem_6rem]">
                    <Link href={`/evidence/${encodeURIComponent(t.taskId)}`} className="min-w-0 truncate font-medium text-ink no-underline group-hover:underline dark:text-zinc-100" title={t.taskId}>{t.title}</Link>
                    <span className={`text-sm ${TONE_TEXT[tone]}`}>{VERIFICATION_TEXT[t.verificationStatus] ?? humanize(t.verificationStatus)}</span>
                    <span className="text-sm text-zinc-500 tabular-nums sm:text-right dark:text-zinc-400" title="Highest proof level reached">{t.proofLevel ? `proof ${t.proofLevel}` : 'no proof'}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}
