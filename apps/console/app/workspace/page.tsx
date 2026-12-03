import { Suspense } from 'react';
import { Workspace } from '@/components/workspace/workspace';
import { readSettings } from '@/lib/server/console-settings';
import { canManageProjects } from '@/lib/auth';
import { getSession } from '@/lib/server/session';
import { webSearchUnavailable } from '@/lib/settings-assistant';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'AI Workspace' };

export default async function WorkspacePage() {
  const [{ assistant }, session] = await Promise.all([readSettings(), getSession()]);
  // Chats are stored per tenant + user in this browser.
  const owner = `${session?.tenant ?? '-'}:${session?.principalId ?? session?.subject ?? 'anonymous'}`;
  return <Suspense><Workspace owner={owner} defaultMode={assistant.defaultMode} allowAutonomous={assistant.allowAutonomous}
    webSearchUnavailable={webSearchUnavailable(assistant.provider, process.env)} canCreateProjects={canManageProjects(session)} /></Suspense>;
}
