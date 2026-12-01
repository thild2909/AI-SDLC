import Link from 'next/link';
import { InboxList } from '@/components/inbox/inbox-list';
import { canApprove, canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { INBOX_KINDS, INBOX_STATUSES, KIND_PLURAL, STATUS_LABEL, inboxCounts } from '@/lib/inbox';
import { firstOf, withParams, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Inbox' };

export default async function Inbox({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const kind = firstOf(sp.kind, INBOX_KINDS);
  const status = firstOf(sp.status, INBOX_STATUSES) ?? 'open';
  const [session, open] = await Promise.all([
    getSession(),
    // counts for the header and the tabs (open items of every kind)
    api().then((c) => settle(c.inbox.list.query({ status: 'open', limit: 100 }))),
  ]);
  const counts = open.ok ? inboxCounts(open.data.items) : null;
  const more = open.ok && !!open.data.nextCursor;
  const href = (patch: Record<string, string | undefined>) => `/inbox${withParams(sp, { ...patch, item: undefined })}`;

  return (
    <>
      <header className="mb-6">
        <h1>Inbox</h1>
        <p className="muted mt-1 max-w-[68ch] text-sm">
          {counts === null ? 'Questions, approvals and escalations the agents are waiting on.'
            : counts.total === 0 ? 'Nothing is waiting on people right now.'
              : <>{counts.total}{more ? '+' : ''} decision{counts.total === 1 ? '' : 's'} waiting on people{counts.overdue ? <>, <span className="text-red-700 dark:text-red-400">{counts.overdue} overdue</span></> : null}. Every decision is recorded in the audit trail.</>}
        </p>
      </header>

      <div className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3 border-b border-line dark:border-line-dark">
        <nav aria-label="Kind" className="-mb-px flex gap-1 overflow-x-auto overflow-y-hidden pb-px">
          <Link href={href({ kind: undefined })} aria-current={!kind ? 'page' : undefined} className="tab">All</Link>
          {INBOX_KINDS.map((k) => (
            <Link key={k} href={href({ kind: k })} aria-current={kind === k ? 'page' : undefined} className="tab">
              {KIND_PLURAL[k]}
              {counts && counts.byKind[k] ? <span className="text-xs text-zinc-400 tabular-nums dark:text-zinc-500">{counts.byKind[k]}</span> : null}
            </Link>
          ))}
        </nav>
        <nav aria-label="Status" className="flex gap-3 pb-2 text-sm">
          {INBOX_STATUSES.map((s) => (
            <Link key={s} href={href({ status: s === 'open' ? undefined : s })} aria-current={status === s ? 'page' : undefined}
              className={`no-underline hover:underline ${status === s ? 'font-medium text-ink dark:text-white' : 'text-zinc-500 dark:text-zinc-400'}`}>{STATUS_LABEL[s]}</Link>
          ))}
        </nav>
      </div>

      <InboxList kind={kind} status={status} canWrite={canWrite(session)} canApprove={canApprove(session)} principal={session?.subject ?? null} />
    </>
  );
}
