import { Suspense } from 'react';
import { Workspace } from '@/components/workspace/workspace';
import { readSettings } from '@/lib/server/console-settings';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'AI Workspace' };

export default async function WorkspacePage() {
  const { assistant } = await readSettings();
  return <Suspense><Workspace defaultMode={assistant.defaultMode} allowAutonomous={assistant.allowAutonomous} /></Suspense>;
}
