import { ChatsPage } from '@/components/workspace/chats-page';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Chats' };

/** All workspace conversations of this user (Claude-style "Chats"): search, filter by project, rename, delete. */
export default async function Page() {
  const session = await getSession();
  const owner = `${session?.tenant ?? '-'}:${session?.principalId ?? session?.subject ?? 'anonymous'}`;
  return <ChatsPage owner={owner} />;
}
