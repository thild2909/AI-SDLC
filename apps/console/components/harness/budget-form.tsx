'use client';
/**
 * Budget settings for one task / agent-run scope. Shows the enforced limits (exec.budgets → PDP BudgetPolicy), the
 * planned budget and the risk-tier default; a change above the tier default becomes an Inbox approval (approver ≠
 * requester) and is applied only once approved. Lead/admin only (the platform enforces).
 */
import Link from 'next/link';
import { useMemo, useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, KeyValues, Level, Time } from '@/components/ui';
import { BUDGET_FIELDS, formatDim, parseLimits, previewBudget, type BudgetKey, type BudgetView } from '@/lib/harness';
import { trpc } from '@/lib/trpc/react';

const DIM: Record<BudgetKey, string> = { tokens: 'tokens', usd: 'usd', wallClockSec: 'wall_clock_sec', toolCalls: 'tool_calls' };
const fmt = (k: BudgetKey, v: number | undefined | null) => (v === undefined || v === null ? '—' : formatDim(DIM[k], v));

export function BudgetEditor({ initial, canOperate }: { initial: BudgetView; canOperate: boolean }) {
  const utils = trpc.useUtils();
  const q = trpc.harness.budgets.get.useQuery(initial.scope, { initialData: initial, refetchInterval: initial.pending ? 5000 : false });
  const v = q.data ?? initial;
  const [raw, setRaw] = useState<Partial<Record<BudgetKey, string>>>({});
  const [reason, setReason] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const current = v.budget?.limits ?? {};
  const proposed = useMemo(() => parseLimits(raw), [raw]);
  const preview = previewBudget(proposed, current, v.tierDefault);
  const set = trpc.harness.budgets.set.useMutation({
    onSuccess: async (r) => {
      setDone(r.status === 'applied' ? 'Limits applied (recorded as an intervention).' : `Above the ${v.riskTier} default (${r.aboveDefault.join(', ')}): sent to the Inbox for an approver — applied once approved.`);
      setRaw({}); setReason('');
      await utils.harness.budgets.get.invalidate(v.scope);
      await utils.harness.budgets.list.invalidate();
    },
  });
  function submit(e: FormEvent) {
    e.preventDefault();
    setDone(null);
    if (preview.invalid || reason.trim().length < 3) return;
    set.mutate({ scope: v.scope, limits: proposed, reason: reason.trim() });
  }
  return (
    <div className="space-y-4">
      <KeyValues items={[
        ['Scope', <span key="s">{v.scope.kind.replace('_', ' ')} <span className="mono">{v.scope.id}</span></span>],
        ['Task', <Link key="t" href={`/tasks/${encodeURIComponent(v.taskId)}`} className="mono">{v.taskId}</Link>],
        ['Risk tier / role', <span key="r"><Level value={v.riskTier} /> {v.role ?? '—'}</span>],
        ['Pending change', v.pending ? <span key="p"><Badge value="awaiting_approval" /> <Link href="/inbox">Inbox item {v.pending.inboxItemId}</Link> · requested by {v.pending.requestedBy} · <Time iso={v.pending.createdAt} /></span> : 'none'],
      ]} />
      <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Budget limits" tabIndex={0}>
        <table className="tbl">
          <thead><tr><th scope="col">Dimension</th><th scope="col">Enforced limit</th><th scope="col">Spent (ledger)</th><th scope="col">Planned</th><th scope="col">{v.riskTier} default</th>{canOperate ? <th scope="col">New limit</th> : null}</tr></thead>
          <tbody>{BUDGET_FIELDS.map((f) => {
            const above = preview.aboveDefault.includes(f.key);
            return (
              <tr key={f.key}>
                <th scope="row" className="text-left font-medium">{f.label}</th>
                <td className="tabular-nums">{v.budget ? (v.budget.limits[f.key] !== undefined ? fmt(f.key, v.budget.limits[f.key]) : 'unlimited') : 'not set'}</td>
                <td className="tabular-nums">{v.budget ? fmt(f.key, v.budget.spent[f.key]) : '—'}</td>
                <td className="tabular-nums">{fmt(f.key, v.planned?.[f.key])}</td>
                <td className="tabular-nums">{fmt(f.key, v.tierDefault[f.key])}</td>
                {canOperate ? (
                  <td>
                    <label className="sr-only" htmlFor={`b-${f.key}`}>New {f.label} limit</label>
                    <input id={`b-${f.key}`} type="number" min={0} step={f.step} inputMode="decimal" className="w-36" value={raw[f.key] ?? ''} placeholder="keep"
                      onChange={(e) => setRaw((r) => ({ ...r, [f.key]: e.target.value }))} aria-describedby={above ? `above-${f.key}` : undefined} disabled={!!v.pending} />
                    {above ? <p id={`above-${f.key}`} className="text-xs text-amber-800 dark:text-amber-300">above the tier default → approval</p> : null}
                  </td>
                ) : null}
              </tr>
            );
          })}</tbody>
        </table>
      </div>
      {canOperate ? (
        <form onSubmit={submit} className="grid gap-2" aria-label="Change budget limits">
          <label className="flex flex-col gap-1">Reason (recorded with the intervention and the approval package)
            <textarea rows={2} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} disabled={!!v.pending} required />
          </label>
          <p className="text-sm" aria-live="polite">
            {v.pending ? 'A change is already waiting for approval.' : preview.invalid ? <span className="muted">{preview.invalid}</span>
              : preview.needsApproval ? <span className="text-amber-800 dark:text-amber-300">Needs an approver: {preview.aboveDefault.join(', ')} above the {v.riskTier} default.</span>
                : <span>Applies immediately{preview.lowered.length ? ` (lowers ${preview.lowered.join(', ')})` : ''}.</span>}
          </p>
          <div><button className={preview.needsApproval ? 'btn-brand' : 'btn'} disabled={!!v.pending || !!preview.invalid || reason.trim().length < 3 || set.isPending}>{preview.needsApproval ? 'Request approval' : 'Apply limits'}</button></div>
          <MutationStatus error={set.error} pending={set.isPending} success={done} />
        </form>
      ) : <p className="muted text-sm">Read-only: changing budgets requires the lead or admin role.</p>}
      {v.history.length ? (
        <details>
          <summary className="cursor-pointer text-sm">Change requests ({v.history.length})</summary>
          <ul className="mt-2 space-y-1 text-xs">{v.history.map((h) => (
            <li key={h.requestId}><Badge value={h.status === 'applied' ? 'approved' : h.status === 'pending' ? 'awaiting_approval' : 'rejected'} label={h.status} /> {Object.entries(h.proposedLimits).map(([k, x]) => `${k} ${String(x)}`).join(', ')} · {h.requestedBy} · <Time iso={h.createdAt} />{h.decidedNote ? ` · ${h.decidedNote}` : ''}</li>
          ))}</ul>
        </details>
      ) : null}
    </div>
  );
}

export function BudgetScopePicker({ kind, id }: { kind: string; id: string }) {
  return (
    <form className="flex flex-wrap items-end gap-2" aria-label="Open a budget scope">
      <label className="flex flex-col gap-1 text-sm">Scope
        <select name="kind" defaultValue={kind}><option value="task">Task</option><option value="agent_run">Agent run</option></select>
      </label>
      <label className="flex flex-col gap-1 text-sm">Id
        <input name="id" defaultValue={id} placeholder="t_… / ar_…" required className="w-72" />
      </label>
      <button className="btn-secondary">Open</button>
    </form>
  );
}
