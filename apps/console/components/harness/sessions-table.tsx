'use client';
/** Harness sessions with live state (polls `harness.sessions.list`); filters by state group, role and adapter. */
import Link from 'next/link';
import { useState } from 'react';
import { Badge, Empty, Level, Mono, Time } from '@/components/ui';
import { describeError } from '@/lib/errors';
import { formatDim, phaseLabel, stateBadge, statesFor, type HarnessSessionPage, type StateFilter } from '@/lib/harness';
import { trpc } from '@/lib/trpc/react';

const ROLES = ['developer', 'qa', 'architect', 'security', 'devops', 'reviewer', 'verifier', 'docs', 'planner', 'release'] as const;
const ADAPTERS = ['claude-code', 'codex', 'mock'] as const;

export function SessionsTable({ initial, initialFilter }: { initial: HarnessSessionPage | null; initialFilter: StateFilter }) {
  const [filter, setFilter] = useState<StateFilter>(initialFilter);
  const [role, setRole] = useState<string>('');
  const [adapter, setAdapter] = useState<string>('');
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const states = statesFor(filter);
  const input = { ...(states ? { states: states as never } : {}), ...(role ? { agentRole: role as (typeof ROLES)[number] } : {}), ...(adapter ? { adapter: adapter as (typeof ADAPTERS)[number] } : {}), ...(cursor ? { cursor } : {}), limit: 50 };
  const isInitial = filter === initialFilter && !role && !adapter && !cursor;
  const q = trpc.harness.sessions.list.useQuery(input, { refetchInterval: 5000, refetchIntervalInBackground: false, ...(isInitial && initial ? { initialData: initial } : {}) });
  const page = q.data;
  return (
    <div className="space-y-3">
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => e.preventDefault()} aria-label="Filter sessions">
        <fieldset className="flex flex-wrap gap-1" aria-label="State">
          {(['active', 'waiting', 'ended', 'all'] as const).map((f) => (
            <button key={f} type="button" className={f === filter ? 'btn !py-1 text-xs' : 'btn-secondary !py-1 text-xs'} aria-pressed={f === filter} onClick={() => { setFilter(f); setCursor(undefined); }}>
              {f === 'active' ? 'Active' : f === 'waiting' ? 'Paused / escalated' : f === 'ended' ? 'Ended' : 'All'}
            </button>
          ))}
        </fieldset>
        <label className="flex flex-col gap-1 text-xs">Agent role
          <select value={role} onChange={(e) => { setRole(e.target.value); setCursor(undefined); }}><option value="">Any</option>{ROLES.map((r) => <option key={r}>{r}</option>)}</select>
        </label>
        <label className="flex flex-col gap-1 text-xs">Adapter
          <select value={adapter} onChange={(e) => { setAdapter(e.target.value); setCursor(undefined); }}><option value="">Any</option>{ADAPTERS.map((a) => <option key={a}>{a}</option>)}</select>
        </label>
        <span className="muted text-xs" aria-live="polite">{q.error ? `Refresh failed: ${describeError(q.error).message}` : q.isFetching ? 'Refreshing…' : 'Live · every 5s'}</span>
      </form>
      {q.error && !page ? <p role="alert" className="text-sm text-red-700 dark:text-red-300">{describeError(q.error).title}: {describeError(q.error).message}</p> : null}
      {!page ? (q.isLoading ? <p className="muted text-sm">Loading sessions…</p> : null) : page.items.length === 0 ? <Empty>No harness sessions match. Sessions appear when the orchestrator dispatches a task to the harness.</Empty> : (
        <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Harness sessions" tabIndex={0}>
          <table className="tbl">
            <thead><tr><th scope="col">Session</th><th scope="col">State</th><th scope="col">Phase</th><th scope="col">Agent</th><th scope="col">Tier</th><th scope="col">Turn</th><th scope="col">Spent / limit</th><th scope="col">Started</th></tr></thead>
            <tbody>{page.items.map((s) => (
              <tr key={s.sessionId}>
                <td><Link href={`/harness/sessions/${encodeURIComponent(s.sessionId)}`} className="mono font-medium">{s.sessionId}</Link><div className="muted line-clamp-1 max-w-xs text-xs" title={s.goal}>{s.goal || s.taskId}</div></td>
                <td><Badge value={stateBadge(s.state)} label={s.state.replace(/_/g, ' ')} />{s.live ? <span className="sr-only"> (running now)</span> : null}</td>
                <td className="text-xs">{phaseLabel(s.loopPhase)}</td>
                <td className="text-xs">{s.agentRole || '—'}<div className="muted"><Mono>{s.adapter}</Mono></div></td>
                <td><Level value={s.riskTier} /></td>
                <td className="tabular-nums">{s.turn}{s.repairLoops ? <span className="muted text-xs"> · {s.repairLoops} repair</span> : null}</td>
                <td className="text-xs tabular-nums">
                  {s.spent ? `${formatDim('tokens', s.spent.tokens)} tok · ${formatDim('usd', s.spent.usd)}` : '—'}
                  {s.limit ? <div className="muted">of {formatDim('tokens', s.limit.tokens)} · {formatDim('usd', s.limit.usd)}</div> : null}
                </td>
                <td><Time iso={s.createdAt} /></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <div className="flex gap-2">
        {cursor ? <button type="button" className="btn-secondary text-xs" onClick={() => setCursor(undefined)}>← First page</button> : null}
        {page?.nextCursor ? <button type="button" className="btn-secondary text-xs" onClick={() => setCursor(page.nextCursor ?? undefined)}>Next page →</button> : null}
      </div>
    </div>
  );
}
