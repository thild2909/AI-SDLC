import Link from 'next/link';
import { Badge, Empty, ErrorPanel, KeyValues, Mono, Notice, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { buildExecutionChain, toolCallsWithoutDecision, type ChainKind } from '@/lib/audit';
import { canAudit } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { formatUsd, humanize } from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Audit' };

const KIND_LABEL: Record<ChainKind, string> = { event: 'Event', agent_run: 'Agent run', policy: 'Policy', tool: 'Tool call', checkpoint: 'Checkpoint' };

export default async function Audit({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const executionId = first(sp.executionId);
  const session = await getSession();
  return (
    <>
      <PageHeader title="Audit" subtitle="Reconstruct an execution chain (docs/03 §15.1): hash-chained events, agent runs, policy decisions, tool calls and checkpoints." />
      {!canAudit(session) ? <div className="mb-4"><Notice tone="warn">Reconstruction requires the lead, admin or auditor role; the platform will refuse other callers.</Notice></div> : null}
      <form className="mb-6 flex flex-wrap items-end gap-3" aria-label="Reconstruct">
        <label className="flex flex-col gap-1">Execution, agent run or task id <input name="executionId" defaultValue={executionId} required className="w-80 max-w-full font-mono" /></label>
        <button className="btn">Reconstruct</button>
      </form>
      {executionId ? <Reconstruction id={executionId} /> : <Empty>Enter an id to reconstruct its execution chain.</Empty>}
    </>
  );
}

async function Reconstruction({ id }: { id: string }) {
  const r = await settle((await api()).audit.reconstruct.query({ executionId: id }));
  if (!r.ok) return <ErrorPanel error={r.error} context="audit.reconstruct" />;
  const d = r.data;
  const chain = buildExecutionChain(d);
  const unguarded = toolCallsWithoutDecision(d);
  return (
    <div className="space-y-6">
      <Section id="h-sum" title="Chain integrity">
        <KeyValues items={[
          ['Hash chain', <span key="c"><Badge value={d.chain.valid ? 'valid' : 'broken'} /> {d.chain.checked} entries checked{d.chain.brokenAt ? ` · broken at seq ${d.chain.brokenAt}` : ''}{d.chain.reason ? ` — ${d.chain.reason}` : ''}</span>],
          ['Task', d.taskId ? <Link key="t" href={`/tasks/${encodeURIComponent(d.taskId)}`} className="mono">{d.taskId}</Link> : '—'],
          ['Work item', d.workItemId ? <Link key="w" href={`/work/${encodeURIComponent(d.workItemId)}`} className="mono">{d.workItemId}</Link> : '—'],
          ['Counts', `${d.events.length} events · ${d.agentRuns.length} runs · ${d.policyDecisions.length} decisions · ${d.toolCalls.length} tool calls · ${d.checkpoints.length} checkpoints`],
          ['Cost', formatUsd(d.agentRuns.reduce((s, a) => s + a.usd, 0))],
        ]} />
        {unguarded.length ? <div className="mt-3"><Notice tone="bad">Tool calls without a recorded policy decision: {unguarded.join(', ')}</Notice></div> : null}
      </Section>
      {d.agentRuns.length ? (
        <Section id="h-runs" title="Agent runs">
          <TableWrap label="Agent runs">
            <table className="tbl">
              <thead><tr><th scope="col">Run</th><th scope="col">Status</th><th scope="col">Adapter / model</th><th scope="col">Harness</th><th scope="col">Sandbox attestation</th><th scope="col">Contract</th><th scope="col">Context digest</th><th scope="col">Started → ended</th></tr></thead>
              <tbody>{d.agentRuns.map((a) => (
                <tr key={a.agentRunId}>
                  <td className="mono">{a.agentRunId}</td><td><Badge value={a.status} /></td><td>{a.adapter} {a.adapterVersion} · {a.model}</td><td className="mono">{a.harnessVersion}</td>
                  <td className="mono">{a.sandboxAttestation.slice(0, 16)}</td><td className="mono">{a.contractHash.slice(0, 12)}</td><td className="mono">{a.contextDigest?.slice(0, 12) ?? '—'}</td>
                  <td className="text-xs"><Time iso={a.startedAt} /> → <Time iso={a.endedAt} /></td>
                </tr>
              ))}</tbody>
            </table>
          </TableWrap>
        </Section>
      ) : null}
      <Section id="h-chain" title={`Execution chain (${chain.length})`}>
        {chain.length === 0 ? <Empty>Nothing recorded for this id.</Empty> : (
          <ol className="relative space-y-2 border-l border-slate-300 pl-4 dark:border-slate-700">
            {chain.map((c) => (
              <li key={c.key} className="text-sm">
                <span aria-hidden="true" className="absolute -left-1.5 mt-1.5 h-3 w-3 rounded-full border-2 border-white bg-indigo-500 dark:border-slate-900" />
                <div className="flex flex-wrap items-center gap-2">
                  <time className="mono muted" dateTime={c.at}>{c.at.replace('T', ' ').slice(0, 23)}</time>
                  <Badge value={c.kind} tone="muted" label={KIND_LABEL[c.kind]} />
                  {c.seq !== null ? <span className="mono muted">#{c.seq}</span> : null}
                  <span className="font-medium break-all">{c.title}</span>
                  {c.status ? <Badge value={c.status} label={humanize(c.status)} /> : null}
                </div>
                <p className="muted break-words text-xs"><Mono>{c.detail}</Mono></p>
              </li>
            ))}
          </ol>
        )}
      </Section>
    </div>
  );
}
