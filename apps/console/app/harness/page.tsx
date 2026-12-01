import { RunnerCards } from '@/components/harness/runner-cards';
import { SessionsTable } from '@/components/harness/sessions-table';
import { ErrorPanel } from '@/components/ui';
import { settle } from '@/lib/errors';
import { statesFor, type StateFilter } from '@/lib/harness';
import { firstOf, type SearchParams } from '@/lib/params';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Harness' };

const FILTERS = ['active', 'waiting', 'ended', 'all'] as const;

export default async function HarnessPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const filter: StateFilter = firstOf(sp.state, FILTERS) ?? 'all';
  const client = await api();
  const states = statesFor(filter);
  const [runner, sessions] = await Promise.all([
    settle(client.harness.runner.query()),
    settle(client.harness.sessions.list.query({ ...(states ? { states: states as never } : {}), limit: 50 })),
  ]);
  return (
    <>
      {runner.ok ? <RunnerCards h={runner.data} /> : runner.error.msnCode === 'UPSTREAM_TRANSIENT' ? (
        <section aria-label="Runner" className="mb-10 border-l-[3px] border-amber-500 pl-4 text-sm dark:border-amber-400">
          <p className="font-medium">The harness runner is offline.</p>
          <p className="muted mt-0.5">Sessions and live controls are unavailable until it is back (MSN_HARNESS_ADDR). Tool policies and budgets still work.</p>
        </section>
      ) : <div className="mb-10"><ErrorPanel error={runner.error} context="harness.runner" /></div>}
      {!sessions.ok && sessions.error.msnCode !== 'UPSTREAM_TRANSIENT' ? <div className="mb-4"><ErrorPanel error={sessions.error} context="harness.sessions.list" /></div> : null}
      <SessionsTable initial={sessions.ok ? sessions.data : null} initialFilter={filter} />
    </>
  );
}
