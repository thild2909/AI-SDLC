'use client';
/**
 * Live session detail: the journal-derived read model (`harness.sessions.get`) is refreshed whenever the bridged
 * StreamEvents feed (`harness.sessions.events`, cursor-polled like the task event stream) reports a structural change.
 */
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, KeyValues, Level, Mono, Section, Time } from '@/components/ui';
import { describeError } from '@/lib/errors';
import { ACTIVE_STATES, isStructural, liveSummary, mergeLive, stateBadge, type HarnessLiveEvent, type HarnessSession } from '@/lib/harness';
import { trpc } from '@/lib/trpc/react';
import { OperatorControls } from './operator-controls';
import { AttributionPanel, BudgetMeters, CheckpointList, EntropyPanel, LoopTimeline, PhaseRail, SandboxPanel } from './panels';

function LiveFeed({ sessionId, onStructural, active }: { sessionId: string; onStructural: () => void; active: boolean }) {
  const [after, setAfter] = useState(0);
  const [lines, setLines] = useState<HarnessLiveEvent[]>([]);
  const [paused, setPaused] = useState(false);
  const q = trpc.harness.sessions.events.useQuery({ sessionId, after }, { refetchInterval: paused ? false : active ? 2000 : 10_000, refetchIntervalInBackground: false, staleTime: 0 });
  useEffect(() => {
    const items = q.data?.items;
    if (!items?.length) return;
    setLines((b) => mergeLive(b, items));
    setAfter(items[items.length - 1]!.cursor);
    if (items.some((e) => isStructural(e.type))) onStructural();
  }, [q.data, onStructural]);
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <span aria-live="polite" className="muted">
          {paused ? 'Paused' : q.data?.streaming ? 'Live (StreamEvents)' : q.data?.ended ? 'Run ended. Reconnects on resume' : 'Connecting…'} · {lines.length} events{q.data?.error ? ` · stream error: ${q.data.error}` : ''}
        </span>
        <button type="button" className="btn-secondary !px-2 !py-0.5 text-xs" aria-pressed={paused} onClick={() => setPaused((p) => !p)}>{paused ? 'Resume feed' : 'Pause feed'}</button>
      </div>
      {q.error ? <p role="alert" className="mb-2 text-sm text-red-700 dark:text-red-300">{describeError(q.error).title}: {describeError(q.error).message}</p> : null}
      <div className="max-h-72 overflow-y-auto rounded-md bg-bubble p-2 font-mono text-xs dark:bg-sidebar-dark" role="log" aria-label="Live harness events" tabIndex={0}>
        {lines.length === 0 ? <p className="muted p-2">{q.isLoading ? 'Loading…' : 'No live events (the runner only streams the current run; the timeline below is the durable journal).'}</p> : (
          <ol className="space-y-0.5">
            {lines.map((e) => (
              <li key={e.cursor} className="grid grid-cols-[4.5rem_minmax(8rem,14rem)_1fr] gap-2">
                <span className="muted">{e.at ? e.at.slice(11, 19) : '--:--:--'}</span>
                <span className="truncate font-semibold" title={e.type}>{e.type}</span>
                <span className="break-words">{liveSummary(e)}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

export function SessionDetailView({ initial, canOperate }: { initial: HarnessSession; canOperate: boolean }) {
  const sessionId = initial.summary.sessionId;
  const utils = trpc.useUtils();
  const active = ACTIVE_STATES.has(initial.summary.state);
  const q = trpc.harness.sessions.get.useQuery({ sessionId }, { initialData: initial, refetchInterval: active ? 15_000 : false, refetchIntervalInBackground: false });
  const d = q.data ?? initial;
  const last = useRef(0);
  const refresh = useCallback(() => {
    const now = Date.now();
    if (now - last.current < 1500) return;
    last.current = now;
    void utils.harness.sessions.get.invalidate({ sessionId });
  }, [utils, sessionId]);
  const [resumeTarget, setResumeTarget] = useState<string | null>(null);
  const s = d.summary;
  return (
    <div className="space-y-6">
      <p className="muted text-xs" aria-live="polite">{q.error ? `Refresh failed: ${describeError(q.error).message}` : q.isFetching ? 'Refreshing…' : `Read model from the hash-chained journal (${d.journal.entries} entries)`}</p>
      <div className="grid gap-6 lg:grid-cols-[3fr_2fr]">
        <Section id="h-sum" title="Session">
          <KeyValues items={[
            ['State', <span key="s"><Badge value={stateBadge(s.state)} label={s.state.replace(/_/g, ' ')} />{s.live ? <span className="muted text-xs"> · running on {s.runnerId}</span> : null}</span>],
            ['Loop', <PhaseRail key="p" phase={d.loopPhase} state={s.state} />],
            ['Task', <span key="t"><Link href={`/tasks/${encodeURIComponent(s.taskId)}`} className="mono">{s.taskId}</Link> · work item <Link href={`/work/${encodeURIComponent(s.workItemId)}`} className="mono">{s.workItemId}</Link></span>],
            ['Agent', <span key="a">{s.agentRole || '-'} · adapter <Mono>{s.adapter}</Mono> · run <Mono>{s.agentRunId ?? '-'}</Mono></span>],
            ['Risk / autonomy', <span key="r"><Level value={s.riskTier} /> {d.contract?.autonomy ? <Level value={d.contract.autonomy} /> : null}</span>],
            ['Turn / repair loops', `${s.turn} / ${s.repairLoops}`],
            ['Fencing token', <span key="f">{s.fencingToken}{d.lease ? <span className="muted"> · task lease {d.lease.holder} token {d.lease.fencingToken} ({d.lease.live ? 'live' : 'expired'})</span> : <span className="muted"> · no task lease</span>}</span>],
            ['Outcome', d.outcome ? <span key="o"><Badge value={d.outcome.outcome} />{d.outcome.reason ? ` ${d.outcome.reason}` : ''}{d.outcome.inboxItemId ? <> · <Link href="/inbox">inbox {d.outcome.inboxItemId}</Link></> : null}</span> : 'running'],
            ['Journal', <span key="j"><Badge value={d.journal.chainValid ? 'valid' : 'broken'} label={d.journal.chainValid ? 'hash chain valid' : `chain broken at #${d.journal.brokenAtSeq}`} /> <Mono title={d.journal.headHash ?? ''}>{(d.journal.headHash ?? '').slice(0, 16)}</Mono></span>],
            ['Started', <Time key="c" iso={s.createdAt} />],
          ]} />
        </Section>
        <Section id="h-ops" title="Operator controls">
          {!canOperate ? <p className="muted mb-2 text-sm">Read-only: operator actions require the lead or admin role.</p> : null}
          <OperatorControls sessionId={sessionId} op={d.operator} canOperate={canOperate} onDone={refresh} resumeCheckpointId={resumeTarget} onResumeTargetHandled={() => setResumeTarget(null)} />
          {d.resumeRequests.length ? (
            <div className="mt-4">
              <h3 className="mb-1">Resume requests</h3>
              <ul className="space-y-1 text-xs">{d.resumeRequests.map((r) => (
                <li key={r.requestId}><Badge value={r.status === 'honoured' ? 'done' : r.status} label={r.status} /> <Mono>{r.checkpointId}</Mono> by {r.requestedBy.replace(/#iv_.*$/, '')} · <Time iso={r.createdAt} />{r.note ? ` · ${r.note}` : ''}{r.honouredFencingToken ? ` · token ${r.honouredFencingToken}` : ''}</li>
              ))}</ul>
            </div>
          ) : null}
        </Section>
      </div>

      <Section id="h-live" title="Live events"><LiveFeed sessionId={sessionId} onStructural={refresh} active={ACTIVE_STATES.has(s.state)} /></Section>

      <Section id="h-loop" title="Loop timeline (Observe → Reason → Act → Verify → Attribute → Recover)"><LoopTimeline d={d} /></Section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section id="h-budget" title="Budget"><BudgetMeters dims={d.budget} />
          <p className="mt-2 text-xs"><Link href={`/harness/budgets?kind=task&id=${encodeURIComponent(s.taskId)}`}>Task budget settings →</Link>{s.agentRunId ? <> · <Link href={`/harness/budgets?kind=agent_run&id=${encodeURIComponent(s.agentRunId)}`}>agent-run budget →</Link></> : null}</p>
        </Section>
        <Section id="h-cp" title={`Checkpoints (${d.checkpoints.length})`}><CheckpointList items={d.checkpoints} canRequest={canOperate && d.operator.canRequestResume && !d.operator.pendingResumeRequest} onRequest={setResumeTarget} /></Section>
      </div>

      <Section id="h-sbx" title="Sandbox"><SandboxPanel s={d.sandbox} /></Section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section id="h-attr" title="Failure attribution"><AttributionPanel items={d.attributions} /></Section>
        <Section id="h-ent" title="Entropy audit"><EntropyPanel items={d.entropy} /></Section>
      </div>

      {d.interventions.length || d.decisionTrace.length ? (
        <div className="grid gap-6 lg:grid-cols-2">
          <Section id="h-iv" title="Interventions (journal)">
            {d.interventions.length ? <ul className="space-y-1 text-sm">{d.interventions.map((i) => <li key={i.seq}><Badge value={i.type} tone="warn" /> {i.actor} · {i.reasonCode} · <Time iso={i.at} /></li>)}</ul> : <p className="muted text-sm">None.</p>}
          </Section>
          <Section id="h-trace" title="Decision trace (replay)">
            <ol className="max-h-64 space-y-0.5 overflow-y-auto font-mono text-xs">{d.decisionTrace.map((t, i) => <li key={i} className="break-words">{t}</li>)}</ol>
          </Section>
        </div>
      ) : null}

      {d.contract ? (
        <Section id="h-contract" title="Task contract">
          <KeyValues items={[
            ['Goal', d.contract.goal], ['Contract hash', <Mono key="h">{d.contract.contractHash}</Mono>], ['Spec', d.contract.specId ? `${d.contract.specId} v${d.contract.specVersion}` : '-'],
            ['Acceptance', d.contract.acceptanceIds.join(', ') || '-'], ['Required checks', d.contract.requiredChecks.join(', ') || '-'],
            ['Ownership', <Mono key="o">{d.contract.ownershipPaths.join(' ') || '-'}</Mono>], ['Protected', <Mono key="p">{d.contract.protectedPaths.join(' ') || '-'}</Mono>],
            ['Allowed capabilities', d.contract.allowedCapabilities.join(', ') || 'catalog'], ['Forbidden', d.contract.forbiddenActions.join(', ') || '-'],
            ['Memory / context', `${d.contract.memoryProfile ?? '-'} / ${d.contract.contextProfile ?? '-'}`], ['Repo', d.contract.repoRef ? `${d.contract.repoRef}${d.contract.baseCommit ? ` @ ${d.contract.baseCommit.slice(0, 12)}` : ''}` : '-'],
          ]} />
        </Section>
      ) : null}
    </div>
  );
}
