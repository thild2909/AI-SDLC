/**
 * Presentational panels of a harness session (server- and client-safe; no hooks): loop phase rail, step-by-step
 * timeline with tool calls and policy decisions, checkpoints, budget meters, sandbox, failure attribution, entropy.
 * Tool arguments / results are untrusted data: always rendered as text, never as HTML or instructions.
 */
import type { ReactNode } from 'react';
import { Badge, DataBlock, Empty, KeyValues, Level, Mono, Time } from '@/components/ui';
import {
  LOOP_PHASES, callTone, formatMs, meter, phaseIndex, phaseLabel, stepPhases, stepStats, verdictTone,
  type HarnessCheckpoint, type HarnessSession, type HarnessStep, type HarnessToolCall,
} from '@/lib/harness';
import { TONE_BADGE } from '@/lib/status';

export function PhaseRail({ phase, state }: { phase: string; state: string }) {
  const cur = phaseIndex(phase);
  return (
    <div>
      <ol className="flex flex-wrap items-center gap-1" aria-label={`Loop phase: ${phaseLabel(phase)}`}>
        {LOOP_PHASES.map((p, i) => {
          const current = i === cur;
          return (
            <li key={p} aria-current={current ? 'step' : undefined}
              className={`rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${current ? TONE_BADGE.info : i < cur ? TONE_BADGE.muted : 'text-zinc-500 ring-zinc-200 dark:ring-zinc-800'}`}>
              {current ? '● ' : ''}{phaseLabel(p)}
            </li>
          );
        })}
      </ol>
      <p className="muted mt-1 text-xs">{cur < 0 ? `${phaseLabel(phase)} · state ${state}` : `Current phase ${phaseLabel(phase)} · state ${state}`}</p>
    </div>
  );
}

function ToolCallRow({ c }: { c: HarnessToolCall }) {
  return (
    <li className="rounded-lg border border-zinc-200 p-2 dark:border-zinc-800">
      <details>
        <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-sm">
          <Badge value={c.status} tone={callTone(c)} />
          <span className="mono font-semibold">{c.capability}</span>
          {c.toolId ? <span className="muted mono">{c.toolId}</span> : null}
          {c.sideEffectClass ? <Level value={c.sideEffectClass} /> : null}
          {c.verdict ? <Badge value={c.verdict} tone={verdictTone(c.verdict)} label={`policy: ${c.verdict}`} /> : null}
          {c.guardVerdict && c.guardVerdict !== 'allow' ? <Badge value={c.guardVerdict} tone={verdictTone(c.guardVerdict)} label={`guard: ${c.guardVerdict}`} /> : null}
          {c.sideEffect ? <Badge value="side effect" tone="warn" label="ledgered side effect" /> : null}
          {c.native ? <Badge value="native" tone="muted" label="vendor-executed" /> : null}
          <span className="muted ml-auto text-xs tabular-nums">{formatMs(c.durationMs)}{c.latencyMs ? ` · backend ${formatMs(c.latencyMs)}` : ''}</span>
        </summary>
        <div className="mt-2 space-y-2 text-xs">
          <KeyValues items={[
            ['Call id', <Mono key="c">{c.callId}</Mono>],
            ['Policy decision', c.policyDecisionId ? <span key="p"><Mono>{c.policyDecisionId}</Mono>{c.decidingPolicies.length ? ` by ${c.decidingPolicies.join(', ')}` : ''}</span> : '—'],
            ['Policy reason', c.policyReason ?? '—'],
            ['Hooks', c.hookReasons.length ? c.hookReasons.join('; ') : '—'],
            ['Result', c.errorCode ? `${c.errorCode}${c.message ? ` — ${c.message}` : ''}` : c.message ?? c.status],
            ['Backend', c.backend ?? '—'],
            ['Idempotency key', c.idempotencyKey ? <Mono key="i">{c.idempotencyKey.slice(0, 24)}…</Mono> : '—'],
            ['Requested / completed', <span key="t"><Time iso={c.requestedAt} /> → <Time iso={c.completedAt} /></span>],
          ]} />
          {c.args ? <DataBlock label="Arguments" value={c.args} /> : null}
          {c.result ? <DataBlock label="Result" value={c.result} /> : null}
        </div>
      </details>
    </li>
  );
}

function StepCard({ s }: { s: HarnessStep }) {
  const st = stepStats(s);
  const phases = stepPhases(s);
  return (
    <li className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
      <div className="flex flex-wrap items-center gap-2">
        <h3>Turn {s.turn}</h3>
        {phases.map((p) => <span key={p} className="chip !px-2 !py-0.5">{phaseLabel(p)}</span>)}
        <span className="muted ml-auto text-xs tabular-nums">
          {st.calls} call{st.calls === 1 ? '' : 's'}{st.denied ? ` · ${st.denied} denied` : ''}{st.errors ? ` · ${st.errors} failed` : ''}{st.pending ? ` · ${st.pending} pending` : ''}
          {' · '}{formatMs(s.durationMs)}{s.tokensIn + s.tokensOut ? ` · ${(s.tokensIn + s.tokensOut).toLocaleString('en')} tok` : ''}{s.usd ? ` · $${s.usd.toFixed(3)}` : ''}
        </span>
      </div>
      {s.text ? <p className="muted mt-1 line-clamp-3 text-xs whitespace-pre-wrap" title="Agent text (data)">{s.text}</p> : null}
      {s.toolCalls.length ? <ul className="mt-2 space-y-1.5">{s.toolCalls.map((c) => <ToolCallRow key={c.callId} c={c} />)}</ul> : null}
      {s.events.length ? (
        <details className="mt-2">
          <summary className="muted cursor-pointer text-xs">{s.events.length} loop event{s.events.length === 1 ? '' : 's'} (verify / attribute / recover / checkpoints)</summary>
          <ol className="mt-1 space-y-0.5 font-mono text-xs">
            {s.events.map((e) => (
              <li key={e.seq} className="grid grid-cols-[3rem_5.5rem_1fr] gap-2"><span className="muted">#{e.seq}</span><span>{e.phase ? phaseLabel(e.phase) : '—'}</span><span className="break-words">{e.summary}</span></li>
            ))}
          </ol>
        </details>
      ) : null}
    </li>
  );
}

export function LoopTimeline({ d }: { d: Pick<HarnessSession, 'steps' | 'lifecycle'> }) {
  return (
    <div className="space-y-3">
      {d.lifecycle.length ? (
        <ol className="space-y-0.5 font-mono text-xs" aria-label="Session lifecycle">
          {d.lifecycle.map((e) => <li key={e.seq} className="grid grid-cols-[3rem_6.5rem_1fr] gap-2"><span className="muted">#{e.seq}</span><span>{e.kind}</span><span className="break-words">{e.summary}</span></li>)}
        </ol>
      ) : null}
      {d.steps.length === 0 ? <Empty>No turns recorded yet — the journal fills as the agent runs.</Empty> : <ol className="space-y-2" aria-label="Loop steps">{d.steps.map((s) => <StepCard key={s.turn} s={s} />)}</ol>}
    </div>
  );
}

export function CheckpointList({ items, canRequest, onRequest }: { items: HarnessCheckpoint[]; canRequest: boolean; onRequest?: (checkpointId: string) => void }) {
  if (!items.length) return <Empty>No checkpoints for this session.</Empty>;
  return (
    <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Checkpoints" tabIndex={0}>
      <table className="tbl">
        <thead><tr><th scope="col">#</th><th scope="col">Kind</th><th scope="col">Created</th><th scope="col">Journal seq</th><th scope="col">Token</th><th scope="col">Workspace</th><th scope="col">Resume</th></tr></thead>
        <tbody>
          {[...items].reverse().map((c) => (
            <tr key={c.checkpointId}>
              <td className="tabular-nums">{c.sequence}{c.latest ? <div><Badge value="latest" tone="info" label="latest" /></div> : null}</td>
              <td><Mono>{c.checkpointId}</Mono><div className="muted text-xs">{c.kind}</div></td>
              <td><Time iso={c.createdAt} /></td>
              <td className="tabular-nums">{c.journalSeq}</td>
              <td className="tabular-nums">{c.fencingToken}</td>
              <td><Mono title={c.workspaceFingerprint}>{c.workspaceFingerprint.slice(0, 12)}</Mono></td>
              <td>
                {c.resumable && canRequest && onRequest
                  ? <button type="button" className="btn-secondary !py-0.5 text-xs" onClick={() => onRequest(c.checkpointId)}>Resume from here…</button>
                  : <span className="muted text-xs">{c.resumable ? 'resumable (lead/admin)' : c.notResumableReason}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function BudgetMeters({ dims }: { dims: HarnessSession['budget'] }) {
  if (!dims.length) return <Empty>No budget recorded.</Empty>;
  return (
    <div className="space-y-3">
      {dims.map((d) => {
        const m = meter(d);
        return (
          <div key={m.name} className="text-sm">
            <div className="flex justify-between gap-2"><span>{m.label}</span><span className="tabular-nums">{m.used} / {m.limit}{d.limit > 0 ? ` · ${m.pct}%` : ''}</span></div>
            <div className="h-1.5 rounded bg-zinc-200 dark:bg-zinc-800" role="meter" aria-label={`${m.label} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(m.barPct)} aria-valuetext={`${m.used} of ${m.limit} (${m.status})`}>
              <div className={`h-1.5 rounded ${m.tone === 'bad' ? 'bg-red-600' : m.tone === 'warn' ? 'bg-amber-500' : m.tone === 'muted' ? 'bg-zinc-400' : 'bg-indigo-600 dark:bg-indigo-400'}`} style={{ width: `${m.barPct}%` }} />
            </div>
          </div>
        );
      })}
      <p className="muted text-xs">The harness asks the policy engine for an extension at 80 % and stops at 100 % (BUDGET_EXHAUSTED).</p>
    </div>
  );
}

export function SandboxPanel({ s }: { s: HarnessSession['sandbox'] }) {
  if (!s) return <Empty>No sandbox information.</Empty>;
  const a = s.attestation;
  const proxyTone = s.credentialProxy === 'configured' ? 'ok' : s.credentialProxy === 'missing' ? 'bad' : 'muted';
  return (
    <div className="space-y-3">
      <KeyValues items={[
        ['Sandbox', s.sandboxId ? <span key="s"><Mono>{s.sandboxId}</Mono> <Badge value={s.status} tone={s.live ? 'info' : 'muted'} label={s.live ? `live (${s.status})` : s.status} /></span> : <Badge value={s.status} tone="muted" label={`${s.status} · ${s.source}`} />],
        ['Driver / isolation', `${s.driver ?? '—'} · ${s.isolation ?? '—'} (profile minimum ${s.minIsolation ?? '—'})`],
        ['Profile', <span key="p"><Mono>{s.profileId}</Mono> · {s.cpus} CPU · {s.memoryMb} MB · TTL {Math.round(s.ttlSec / 60)} min · {s.readOnlyWorkspace ? 'read-only' : 'writable'} workspace · {s.sideEffects.join(', ')}</span>],
        ['Image', s.imageRef ? <span key="i"><Mono>{s.imageRef}</Mono>{s.imageDigest ? <> @ <Mono title={s.imageDigest}>{s.imageDigest.slice(0, 19)}…</Mono></> : null}</span> : <span className="text-red-700 dark:text-red-300">no pinned image</span>],
        ['Network', `${s.networkMode ?? '—'}`],
        ['Credential proxy', <Badge key="c" value={s.credentialProxy} tone={proxyTone} />],
      ]} />
      <div>
        <h3 className="mb-1">Attestation</h3>
        {!a ? <p className="text-sm text-red-700 dark:text-red-300">No attestation: the harness refuses to execute without one.</p> : (
          <KeyValues items={[
            ['Status', <Badge key="v" value={a.verified ? 'verified' : 'invalid'} tone={a.verified ? 'ok' : 'bad'} label={a.verified ? 'verified' : 'not verifiable now'} />],
            ['Digest', <Mono key="d">{a.digest}</Mono>],
            ['Signed', a.signed ? `yes (${a.signatureKeyId ?? 'key'})` : 'no (digest only)'],
            ['Policy bundle', a.policyBundleHash ? <Mono key="pb">{a.policyBundleHash}</Mono> : '—'],
            ['Kernel', a.kernel ?? '—'],
            ['Issued / expires', <span key="t"><Time iso={a.issuedAt} /> → <Time iso={a.expiresAt} /></span>],
            ...(a.problems.length ? [['Notes', <ul key="n" className="list-disc pl-4">{a.problems.map((p, i) => <li key={i}>{p}</li>)}</ul>] as [ReactNode, ReactNode]] : []),
          ]} />
        )}
      </div>
      <div>
        <h3 className="mb-1">Egress allow-list ({s.egressAllow.length})</h3>
        {s.egressAllow.length ? <ul className="mono space-y-0.5">{s.egressAllow.map((r) => <li key={r}>{r}</li>)}</ul> : <p className="muted text-sm">No egress (network none).</p>}
      </div>
    </div>
  );
}

export function AttributionPanel({ items }: { items: HarnessSession['attributions'] }) {
  if (!items.length) return <Empty>No failures attributed — nothing was retried.</Empty>;
  return (
    <ol className="space-y-2">
      {items.map((a) => (
        <li key={`${a.seq}`} className="rounded-lg border border-zinc-200 p-2 text-sm dark:border-zinc-800">
          <div className="flex flex-wrap items-center gap-2">
            <Badge value={a.failureClass} tone="bad" label={a.failureClass} />
            <span className="muted text-xs">confidence {Math.round(a.confidence * 100)}%</span>
            {a.recoveryPlanned ? <Badge value={a.recoveryPlanned} tone={a.escalated ? 'bad' : 'info'} label={`recovery: ${a.recoveryPlanned}${a.escalated ? ' → escalated' : ''}`} /> : null}
            <span className="muted ml-auto text-xs"><Time iso={a.at} /></span>
          </div>
          {a.error ? <p className="mt-1 text-xs text-red-700 dark:text-red-300">Attribution unavailable: {a.error} (escalated — no retry without attribution)</p> : <p className="mt-1 break-words">{a.rootCause}</p>}
          {a.rootCauseKey ? <p className="muted mono mt-0.5">{a.rootCauseKey}</p> : null}
        </li>
      ))}
    </ol>
  );
}

export function EntropyPanel({ items }: { items: HarnessSession['entropy'] }) {
  if (!items.length) return <Empty>No entropy audit yet (runs on each completion claim).</Empty>;
  return (
    <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Entropy audits" tabIndex={0}>
      <table className="tbl">
        <thead><tr><th scope="col">When</th><th scope="col">Score</th><th scope="col">Blocking</th><th scope="col">Warnings</th><th scope="col">Thresholds</th><th scope="col">Evidence</th></tr></thead>
        <tbody>{items.map((e) => (
          <tr key={e.seq}>
            <td><Time iso={e.at} /></td>
            <td className="tabular-nums">{e.score.toFixed(2)}</td>
            <td className="tabular-nums">{e.blocking}</td>
            <td className="tabular-nums">{e.warnings}</td>
            <td><Badge value={e.withinThresholds ? 'passed' : 'failed'} label={e.withinThresholds ? 'within' : 'exceeded'} /></td>
            <td>{e.evidenceId ? <a href={`/evidence/record/${encodeURIComponent(e.evidenceId)}`} className="mono">{e.evidenceId}</a> : '—'}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}
