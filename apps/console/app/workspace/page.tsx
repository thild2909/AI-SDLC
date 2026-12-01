import { Suspense } from 'react';
import { Workspace } from '@/components/workspace/workspace';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'AI Workspace' };

export default function WorkspacePage() {
  return <Suspense><Workspace /></Suspense>;
}
