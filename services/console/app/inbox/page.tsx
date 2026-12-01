import Link from 'next/link';
import { InboxList } from '@/components/inbox/inbox-list';
import { PageHeader } from '@/components/ui';
import { canApprove, canWrite } from '@/lib/auth';
import { firstOf, withParams, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Inbox' };

const KINDS = ['question', 'approval', 'escalation'] as const;
const STATUSES = ['open', 'decided', 'expired'] as const;

export default async function Inbox({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const kind = firstOf(sp.kind, KINDS);
  const status = firstOf(sp.status, STATUSES) ?? 'open';
  const session = await getSession();
  const tab = (label: string, patch: Record<string, string | undefined>, current: boolean) => (
    <Link key={label} href={`/inbox${withParams(sp, patch)}`} aria-current={current ? 'page' : undefined}
      className={`rounded-md px-3 py-1.5 text-sm no-underline ${current ? 'bg-indigo-600 text-white dark:bg-indigo-500' : 'bg-white ring-1 ring-slate-300 dark:bg-slate-900 dark:ring-slate-700'}`}>{label}</Link>
  );
  return (
    <>
      <PageHeader title="Human inbox" subtitle="Questions, approvals and escalations. Every decision is recorded as an intervention (docs/06 §8)." />
      <nav aria-label="Kind" className="mb-2 flex flex-wrap gap-2">
        {tab('All', { kind: undefined }, !kind)}
        {KINDS.map((k) => tab(`${k[0]!.toUpperCase()}${k.slice(1)}s`, { kind: k }, kind === k))}
      </nav>
      <nav aria-label="Status" className="mb-6 flex flex-wrap gap-2">
        {STATUSES.map((s) => tab(s[0]!.toUpperCase() + s.slice(1), { status: s }, status === s))}
      </nav>
      <InboxList kind={kind} status={status} canWrite={canWrite(session)} canApprove={canApprove(session)} principal={session?.subject ?? null} />
    </>
  );
}
