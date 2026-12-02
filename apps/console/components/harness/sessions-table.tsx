'use client';
/**
 * Harness sessions, live (polls `harness.sessions.list` every 5 s). Each row leads with the session's goal, then its
 * state in words, where it is in the agent loop, its turn count and how much of its budget it has used.
 * Filters: state group (segmented), agent role and adapter.
 */
import Link from 'next/link';
import { useState } from 'react';
import { describeError } from '@/lib/errors';
import { formatDateTime, formatRelative } from '@/lib/format';
import { formatDim, sessionStateText, spendShare, statesFor, type HarnessSessionPage, type StateFilter } from '@/lib/harness';
import { trpc } from '@/lib/trpc/react';
import { LoopTrack } from './loop-track';

const ROLES = ['developer', 'frontend', 'backend', 'qa', 'architect', 'designer', 'database', 'security', 'devops', 'reviewer', 'verifier', 'docs', 'planner', 'release', 'monitoring', 'ai_engineer', 'integration', 'compliance', 'test_planner', 'estimator', 'supervisor'] as const;
const ADAPTERS = ['claude-code', 'codex', 'mock'] as const;
const FILTER_LABEL: Record<StateFilter, string> = { active: 'Running', waiting: 'Paused or escalated', ended: 'Ended', all: 'All' };
const TONE_TEXT = { ok: 'text-emerald-700 dark:text-emerald-400', bad: 'text-red-700 dark:text-red-400', warn: 'text-amber-700 dark:text-amber-400', info: 'text-brand-700 dark:text-brand-400', muted: 'text-zinc-500 dark:text-zinc-400' } as const;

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
  const err = q.error ? describeError(q.error) : null;

  return (
    <section aria-labelledby="h-sessions">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-3 border-b border-line pb-2 dark:border-line-dark">
        <h2 id="h-sessions" className="text-title-sm font-semibold">Agent sessions</h2>
        <span className="text-xs text-zinc-500 dark:text-zinc-400" aria-live="polite">{err ? <span className="text-red-700 dark:text-red-400">Refresh failed: {err.message}</span> : q.isFetching ? 'Refreshing…' : 'Updates every 5 seconds'}</span>
      </div>

      <form className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-3" onSubmit={(e) => e.preventDefault()} aria-label="Filter sessions">
        <div className="flex rounded-full border border-line p-0.5 dark:border-line-dark" role="group" aria-label="State">
          {(['active', 'waiting', 'ended', 'all'] as const).map((f) => (
            <button key={f} type="button" aria-pressed={f === filter} onClick={() => { setFilter(f); setCursor(undefined); }}
              className={`rounded-full px-3 py-1 text-[13px] transition-colors ${f === filter ? 'bg-ink text-white dark:bg-white dark:text-ink' : 'text-zinc-600 hover:bg-hover dark:text-zinc-400 dark:hover:bg-hover-dark'}`}>
              {FILTER_LABEL[f]}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-2 text-sm"><span className="muted">Agent</span>
          <select value={role} onChange={(e) => { setRole(e.target.value); setCursor(undefined); }}><option value="">Any role</option>{ROLES.map((r) => <option key={r} value={r}>{r}</option>)}</select>
        </label>
        <label className="flex items-center gap-2 text-sm"><span className="muted">Runs on</span>
          <select value={adapter} onChange={(e) => { setAdapter(e.target.value); setCursor(undefined); }}><option value="">Any adapter</option>{ADAPTERS.map((a) => <option key={a} value={a}>{a}</option>)}</select>
        </label>
      </form>

      {err && !page ? <p role="alert" className="text-sm text-red-700 dark:text-red-400">{err.title}: {err.message}</p> : null}
      {!page ? (q.isLoading ? <p className="muted text-sm">Loading sessions…</p> : null) : page.items.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line px-6 py-10 text-center text-sm dark:border-line-dark">
          No {filter === 'all' ? '' : `${FILTER_LABEL[filter].toLowerCase()} `}sessions{role ? ` for ${role} agents` : ''}.
          <span className="muted mt-1 block">A session starts when the orchestrator hands an agent task to the harness.</span>
        </p>
      ) : (
        <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Agent sessions" tabIndex={0}>
          <table className="w-full min-w-[820px] table-fixed border-collapse text-label">
            <caption className="sr-only">Agent sessions</caption>
            <colgroup><col /><col className="w-36" /><col className="w-44" /><col className="w-14" /><col className="w-32" /><col className="w-24" /></colgroup>
            <thead>
              <tr className="border-b border-line text-left text-xs text-zinc-500 dark:border-line-dark dark:text-zinc-400">
                <th scope="col" className="py-2 pr-4 font-medium">Goal</th>
                <th scope="col" className="py-2 pr-4 font-medium">State</th>
                <th scope="col" className="py-2 pr-4 font-medium">Agent loop</th>
                <th scope="col" className="py-2 pr-4 text-right font-medium">Turn</th>
                <th scope="col" className="py-2 pr-4 font-medium">Budget used</th>
                <th scope="col" className="py-2 text-right font-medium">Started</th>
              </tr>
            </thead>
            <tbody>{page.items.map((s) => {
              const st = sessionStateText(s.state);
              const share = spendShare(s.spent, s.limit);
              return (
                <tr key={s.sessionId} className="group border-b border-zinc-100 align-top transition-colors last:border-0 hover:bg-hover/60 dark:border-zinc-800 dark:hover:bg-hover-dark/60">
                  <td className="py-2.5 pr-4">
                    {/* goals are often a whole task brief: one line here, the full text on hover and in the session */}
                    <Link href={`/harness/sessions/${encodeURIComponent(s.sessionId)}`} className="block truncate font-medium text-ink no-underline group-hover:underline dark:text-zinc-100" title={s.goal || s.sessionId}>{goalLine(s.goal) || `Task ${s.taskId}`}</Link>
                    <p className="mt-0.5 truncate text-caption text-zinc-500 dark:text-zinc-400">{s.agentRole ? `${s.agentRole} agent` : 'Agent'} on {s.adapter}{/^T[2-4]$/.test(s.riskTier) ? <span className="text-amber-700 dark:text-amber-400"> · risk {s.riskTier}</span> : null}</p>
                  </td>
                  <td className={`py-2.5 pr-4 ${TONE_TEXT[st.tone]}`}>{st.label}{s.live ? <span className="sr-only"> (running now)</span> : null}</td>
                  <td className="py-2.5 pr-4"><LoopTrack phase={s.loopPhase} live={s.live} /></td>
                  <td className="py-2.5 pr-4 text-right tabular-nums">{s.turn}{s.repairLoops ? <span className="block text-xs text-amber-700 dark:text-amber-400">{s.repairLoops} repair{s.repairLoops === 1 ? '' : 's'}</span> : null}</td>
                  <td className="py-2.5 pr-4">
                    {s.spent ? <p className="tabular-nums">{formatDim('usd', s.spent.usd)} <span className="muted text-xs">{formatDim('tokens', s.spent.tokens)} tok</span></p> : <span className="muted">-</span>}
                    {share ? (
                      <span className="mt-1 block h-1 w-24 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800" title={`${share.pct}% of the ${share.dim === 'usd' ? 'cost' : 'token'} limit`}>
                        <span className={`block h-full ${share.pct >= 90 ? 'bg-red-600 dark:bg-red-400' : share.pct >= 70 ? 'bg-amber-500 dark:bg-amber-400' : 'bg-zinc-500 dark:bg-zinc-400'}`} style={{ width: `${Math.min(100, share.pct)}%` }} />
                      </span>
                    ) : null}
                  </td>
                  <td className="py-2.5 text-right whitespace-nowrap text-zinc-500 dark:text-zinc-400"><time dateTime={s.createdAt} title={formatDateTime(s.createdAt)}>{formatRelative(s.createdAt)}</time></td>
                </tr>
              );
            })}</tbody>
          </table>
        </div>
      )}
      <div className="mt-4 flex gap-4 text-sm">
        {cursor ? <button type="button" className="text-brand-700 hover:underline dark:text-brand-400" onClick={() => setCursor(undefined)}>Back to the first page</button> : null}
        {page?.nextCursor ? <button type="button" className="text-brand-700 hover:underline dark:text-brand-400" onClick={() => setCursor(page.nextCursor ?? undefined)}>Next 50 sessions</button> : null}
      </div>
    </section>
  );
}

/** First meaningful line of a goal, without markdown markers (headings, bullets, emphasis). */
function goalLine(goal: string | null | undefined): string {
  const line = (goal ?? '').split('\n').map((l) => l.replace(/^\s*(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/, '').replace(/[*_`]+/g, '').trim()).find(Boolean) ?? '';
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}
