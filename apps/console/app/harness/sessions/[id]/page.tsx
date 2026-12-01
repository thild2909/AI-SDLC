import Link from 'next/link';
import { notFound } from 'next/navigation';
import { SessionDetailView } from '@/components/harness/session-detail';
import { ErrorPanel, Mono, PageHeader } from '@/components/ui';
import { settle } from '@/lib/errors';
import { canOperate } from '@/lib/harness';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Harness session' };

export default async function HarnessSessionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const client = await api();
  const [detail, session] = await Promise.all([settle(client.harness.sessions.get.query({ sessionId: id })), getSession()]);
  if (!detail.ok) {
    if (detail.error.code === 'NOT_FOUND') notFound();
    return <><PageHeader title="Harness session" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={detail.error} context="harness.sessions.get" /></>;
  }
  const d = detail.data;
  return (
    <>
      <PageHeader title={d.summary.goal || `Session ${d.summary.sessionId}`}
        subtitle={<><Link href="/harness">← Sessions</Link> · <Mono>{d.summary.sessionId}</Mono> · {d.summary.agentRole || 'agent'} on <Mono>{d.summary.sandboxProfile}</Mono></>} />
      <SessionDetailView initial={d} canOperate={canOperate(session)} />
    </>
  );
}
