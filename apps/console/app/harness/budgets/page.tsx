import Link from 'next/link';
import { BudgetEditor, BudgetScopePicker } from '@/components/harness/budget-form';
import { Badge, Empty, ErrorPanel, Mono, Section, TableWrap, Time } from '@/components/ui';
import { settle } from '@/lib/errors';
import { canOperate, formatDim } from '@/lib/harness';
import { first, firstOf, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Harness · budgets' };

export default async function HarnessBudgets({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const kind = firstOf(sp.kind, ['task', 'agent_run'] as const) ?? 'task';
  const id = first(sp.id)?.trim() ?? '';
  const client = await api();
  const [list, view, session] = await Promise.all([
    settle(client.harness.budgets.list.query()),
    id ? settle(client.harness.budgets.get.query({ kind, id })) : Promise.resolve(null),
    getSession(),
  ]);
  const operator = canOperate(session);
  return (
    <div className="space-y-6">
      <Section id="h-scope" title="Budget settings">
        <div className="space-y-4">
          <p className="muted text-sm">Limits per task and per agent run are enforced by the policy engine on every tool call and agent start (deny when exhausted, ask at the threshold). Lowering or staying within the risk-tier default applies immediately; raising any dimension above the default needs an approver in the Inbox.</p>
          <BudgetScopePicker kind={kind} id={id} />
          {view === null ? null : !view.ok ? <ErrorPanel error={view.error} context="harness.budgets.get" /> : <BudgetEditor initial={view.data} canOperate={operator} />}
        </div>
      </Section>
      <Section id="h-blist" title="Defined budgets">
        {!list.ok ? <ErrorPanel error={list.error} context="harness.budgets.list" /> : (
          <div className="space-y-4">
            {list.data.pending.length ? (
              <div>
                <h3 className="mb-1">Waiting for approval ({list.data.pending.length})</h3>
                <ul className="space-y-1 text-sm">{list.data.pending.map((r) => (
                  <li key={r.requestId}><Badge value="awaiting_approval" /> <Link href={`/harness/budgets?kind=${r.scope.kind}&id=${encodeURIComponent(r.scope.id)}`} className="mono">{r.scope.kind}:{r.scope.id}</Link> · {r.requestedBy} · <Time iso={r.createdAt} /> · <Link href="/inbox">Inbox</Link></li>
                ))}</ul>
              </div>
            ) : null}
            {list.data.budgets.length === 0 ? <Empty>No task or agent-run budgets defined yet. Open a task above to set one (ancestors are created unlimited).</Empty> : (
              <TableWrap label="Budgets">
                <table className="tbl">
                  <thead><tr><th scope="col">Scope</th><th scope="col">Tokens</th><th scope="col">Cost</th><th scope="col">Time</th><th scope="col">Tool calls</th><th scope="col">Reserve</th><th scope="col">Updated</th></tr></thead>
                  <tbody>{list.data.budgets.map((b) => {
                    const cell = (dim: string, spent: number, limit: number | undefined) => <td className="tabular-nums text-xs">{formatDim(dim, spent)} / {limit === undefined ? '∞' : formatDim(dim, limit)}</td>;
                    return (
                      <tr key={b.budgetId}>
                        <td><Link href={`/harness/budgets?kind=${b.scope.kind}&id=${encodeURIComponent(b.scope.id)}`}><Mono>{b.scope.kind}:{b.scope.id}</Mono></Link></td>
                        {cell('tokens', b.spent.tokens, b.limits.tokens)}{cell('usd', b.spent.usd, b.limits.usd)}{cell('wall_clock_sec', b.spent.wallClockSec, b.limits.wallClockSec)}{cell('tool_calls', b.spent.toolCalls, b.limits.toolCalls)}
                        <td className="tabular-nums">{b.reservePct}%</td><td><Time iso={b.updatedAt} /></td>
                      </tr>
                    );
                  })}</tbody>
                </table>
              </TableWrap>
            )}
          </div>
        )}
      </Section>
    </div>
  );
}
