import { Check, Circle, X } from 'lucide-react';
import Link from 'next/link';
import { Forbidden } from '@/components/forbidden';
import { AiConnectionNotice } from '@/components/learning/connection';
import { LoopCActions } from '@/components/learning/loop-c-actions';
import { Badge, BackLink, DataBlock, Empty, ErrorPanel, KeyValues, Mono, Notice, Panel, PillNav, TableWrap, Time } from '@/components/ui';
import { describeError } from '@/lib/errors';
import { LOOP_C_PIPELINE, LOOP_C_STATES, loopCActions, loopCCounts, pct, pipelineStep, signedPct, type LoopCCandidate } from '@/lib/learning';
import { first, withParams, type SearchParams } from '@/lib/params';
import { can, routeRequirement } from '@/lib/permissions';
import { AiHttpError, aiConnection } from '@/lib/server/ai';
import { loopCApi } from '@/lib/server/knowledge';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Loop C candidates' };

/** Pipeline dots: proposed → shadow → evaluated → approved → adopted (rejected / rolled back shown as a badge). */
function Pipeline({ state }: { state: string }) {
  const at = pipelineStep(state);
  if (at < 0) return <Badge value={state} />;
  return (
    <ol className="flex items-center gap-1" aria-label={`Stage: ${state}`}>
      {LOOP_C_PIPELINE.map((s, i) => (
        <li key={s} title={s} className="flex items-center gap-1 text-xs">
          {i < at ? <Check className="size-3.5 text-emerald-600" aria-hidden /> : i === at ? <Circle className="size-3.5 fill-current text-sky-600" aria-hidden /> : <Circle className="size-3.5 text-zinc-300 dark:text-zinc-600" aria-hidden />}
          <span className={i === at ? 'font-medium' : 'sr-only'}>{s}</span>
        </li>
      ))}
    </ol>
  );
}

function Evaluation({ c }: { c: LoopCCandidate }) {
  if (!c.evaluation) return <span className="muted text-xs">not evaluated</span>;
  const e = c.evaluation;
  return (
    <span className="text-xs tabular-nums">
      {e.passed ? <Check className="mr-1 inline size-3.5 text-emerald-600" aria-label="passed" /> : <X className="mr-1 inline size-3.5 text-red-600" aria-label="failed" />}
      {pct(e.verifiedBaseline, 1)} → {pct(e.verifiedCandidate, 1)} <span className="muted">({signedPct(e.uplift)})</span>
    </span>
  );
}

/**
 * Loop C admin (AI `/v1/loop-c/*`): self-improvement candidates (prompts, skills, harness config, router weights, memory
 * profiles, DSPy programs) and their path to adoption. The console only offers what can succeed next; LoopC enforces
 * shadow → held-out pass → owner approval (not the proposer) → adopt on a non-stale base, and one-step rollback.
 */
export default async function LoopCPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const session = await getSession();
  if (!can(session, 'loopc.manage')) return <Forbidden title="Admins only" need={routeRequirement('/learning/loop-c')} roles={session?.roles} />;
  const conn = await aiConnection();
  if (conn.state !== 'connected') return <AiConnectionNotice conn={conn} what="Loop C candidates" />;
  const id = first(sp.id);
  return id ? <CandidateDetail id={id} /> : <CandidateList target={first(sp.target)} state={first(sp.state)} />;
}

async function CandidateList({ target, state }: { target: string | undefined; state: string | undefined }) {
  let all: LoopCCandidate[];
  try { all = await loopCApi.list(target); } catch (e) {
    if (e instanceof AiHttpError && e.status === 503) return <Notice tone="warn"><strong>Loop C is not configured</strong> in this AI service process ({e.detail || 'HTTP 503'}).</Notice>;
    return <ErrorPanel error={describeError(e)} context="AI Loop C API" />;
  }
  const counts = loopCCounts(all);
  const rows = state ? all.filter((c) => c.state === state) : all;
  const base = { ...(target ? { target } : {}) };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <PillNav label="Filter by state" items={[
          { href: `/learning/loop-c${withParams(base, { state: undefined })}`, label: 'All', active: !state, count: all.length },
          ...LOOP_C_STATES.filter((s) => counts[s]).map((s) => ({ href: `/learning/loop-c${withParams(base, { state: s })}`, label: s.replace('_', ' '), active: state === s, count: counts[s] })),
        ]} />
        <form className="flex items-end gap-2" aria-label="Filter by target">
          {state ? <input type="hidden" name="state" value={state} /> : null}
          <label className="flex flex-col gap-1 text-xs">Target <input name="target" defaultValue={target} maxLength={300} placeholder="skill:… / prompt:…" /></label>
          <button className="btn-secondary">Apply</button>
        </form>
      </div>
      <Panel id="h-cands" title="Candidates" flush description="Nothing is adopted outside this process: shadow runs, a sealed held-out benchmark and owner approval come first.">
        {rows.length === 0 ? <div className="p-5"><Empty>No candidates{state ? ` in state ${state}` : ''}.</Empty></div> : (
          <TableWrap label="Loop C candidates"><table className="tbl">
            <thead><tr><th scope="col">Candidate</th><th scope="col">Stage</th><th scope="col">Shadow</th><th scope="col">Held-out evaluation</th><th scope="col">Approval</th><th scope="col">Actions</th></tr></thead>
            <tbody>{rows.map((c) => {
              const a = loopCActions(c);
              return (
                <tr key={c.candidateId}>
                  <td className="max-w-[22rem]">
                    <Link href={`/learning/loop-c?id=${encodeURIComponent(c.candidateId)}`} className="font-medium"><Mono>{c.target}</Mono></Link>
                    <span className="muted block text-xs">{c.kind.replace('_', ' ')} · base v{c.baseVersion}{c.activeVersion !== null ? ` · active v${c.activeVersion}` : ''} · by {c.proposedBy}</span>
                    <span className="muted block text-xs"><Time iso={c.updatedAt ?? c.createdAt} /></span>
                  </td>
                  <td><Pipeline state={c.state} /></td>
                  <td className="text-xs tabular-nums">{c.shadow.runs} run(s)<span className="muted block">{c.shadow.divergences} divergence(s){c.shadow.safetyIncidents ? <> · <span className="text-red-700 dark:text-red-300">{c.shadow.safetyIncidents} safety incident(s)</span></> : null}</span></td>
                  <td><Evaluation c={c} /></td>
                  <td className="text-xs">{c.approval ? <>{c.approval.approved ? 'approved' : 'rejected'} by {c.approval.owner}</> : c.rejectionReason ? <span className="text-red-700 dark:text-red-300">{c.rejectionReason}</span> : <span className="muted">-</span>}</td>
                  <td className="min-w-[14rem]"><p className="muted mb-1 text-xs">{a.why}</p><LoopCActions candidateId={c.candidateId} target={c.target} approve={a.approve} adopt={a.adopt} rollback={a.rollback} /></td>
                </tr>
              );
            })}</tbody>
          </table></TableWrap>
        )}
      </Panel>
    </div>
  );
}

async function CandidateDetail({ id }: { id: string }) {
  let c: LoopCCandidate | null;
  try { c = await loopCApi.get(id); } catch (e) {
    if (e instanceof AiHttpError && e.status === 404) c = null;
    else return <ErrorPanel error={describeError(e)} context="AI Loop C API" />;
  }
  const back = <BackLink href="/learning/loop-c" label="Loop C candidates" />;
  if (!c) return <>{back}<Empty>Candidate {id} not found.</Empty></>;
  const a = loopCActions(c);
  return (
    <div className="space-y-6">
      {back}
      <Panel id="h-cand" title={<Mono>{c.target}</Mono>} description={`${c.kind.replace('_', ' ')} candidate ${c.candidateId}`} actions={<Pipeline state={c.state} />}>
        <KeyValues items={[
          ['State', <Badge key="s" value={c.state} />], ['Proposed by', c.proposedBy], ['Base version', `v${c.baseVersion}`],
          ['Active version', c.activeVersion !== null ? `v${c.activeVersion}` : '-'], ['Shadow', `${c.shadow.runs} run(s), ${c.shadow.divergences} divergence(s), ${c.shadow.safetyIncidents} safety incident(s)`],
          ['Held-out evaluation', <Evaluation key="e" c={c} />],
          ['Reports', c.evaluation ? <span key="r" className="text-xs">baseline <Mono>{c.evaluation.baselineReportId ?? '-'}</Mono> · candidate <Mono>{c.evaluation.candidateReportId ?? '-'}</Mono></span> : '-'],
          ['Approval', c.approval ? `${c.approval.approved ? 'approved' : 'rejected'} by ${c.approval.owner}${c.approval.note ? `: ${c.approval.note}` : ''}` : '-'],
          ['Touched paths', c.touchedPaths.length ? c.touchedPaths.join(', ') : '-'], ['Source tenants', c.sourceTenants.length ? c.sourceTenants.join(', ') : '-'],
          ['Created', <Time key="c" iso={c.createdAt} />], ['Updated', <Time key="u" iso={c.updatedAt} />],
        ]} />
        {c.evaluation?.reasons.length ? <ul className="mt-3 list-disc pl-5 text-xs">{c.evaluation.reasons.map((r) => <li key={r}>{r}</li>)}</ul> : null}
        <div className="mt-4"><p className="muted mb-1 text-xs">{a.why}</p><LoopCActions candidateId={c.candidateId} target={c.target} approve={a.approve} adopt={a.adopt} rollback={a.rollback} /></div>
      </Panel>
      <Panel id="h-payload" title="Proposed change" description="Candidate payload as stored by Loop C (data, not instructions).">
        <DataBlock value={c.payload} label="payload" />
      </Panel>
      <Panel id="h-audit" title="Audit trail" flush description="Append-only Loop C transitions (evaluation.loop_c_events).">
        {c.audit.length === 0 ? <div className="p-5"><Empty>No transitions recorded.</Empty></div> : (
          <TableWrap label="Loop C audit"><table className="tbl">
            <thead><tr><th scope="col">When</th><th scope="col">Event</th><th scope="col">Actor</th><th scope="col">Detail</th></tr></thead>
            <tbody>{c.audit.map((e, i) => (
              <tr key={`${e.event}-${i}`}><td><Time iso={e.at} /></td><td><Badge value={e.event} /></td><td className="text-xs">{e.actor}</td><td className="max-w-[28rem] text-xs"><span className="mono break-words">{e.detail === undefined || e.detail === null ? '' : JSON.stringify(e.detail)}</span></td></tr>
            ))}</tbody>
          </table></TableWrap>
        )}
      </Panel>
    </div>
  );
}
