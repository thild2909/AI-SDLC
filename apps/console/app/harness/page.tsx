import { RunnerCards } from '@/components/harness/runner-cards';
import { SessionsTable } from '@/components/harness/sessions-table';
import { ErrorPanel, Notice, Section } from '@/components/ui';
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
    <div className="space-y-6">
      <Section id="h-runner" title="Runner health">
        {runner.ok ? <RunnerCards h={runner.data} /> : (
          <div className="space-y-2">
            <ErrorPanel error={runner.error} context="harness.runner" />
            {runner.error.msnCode === 'UPSTREAM_TRANSIENT' ? <Notice tone="warn">The harness-runner is not reachable from the platform (MSN_HARNESS_ADDR). Sessions, checkpoints and controls need it; tool policies and budgets below still work.</Notice> : null}
          </div>
        )}
      </Section>
      <Section id="h-sessions" title="Sessions">
        {!sessions.ok ? <ErrorPanel error={sessions.error} context="harness.sessions.list" /> : null}
        <SessionsTable initial={sessions.ok ? sessions.data : null} initialFilter={filter} />
      </Section>
    </div>
  );
}
