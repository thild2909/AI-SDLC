import type { ReactNode } from 'react';
import { LearningTabs } from '@/components/learning/tabs';
import { can } from '@/lib/permissions';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';

export default async function LearningLayout({ children }: { children: ReactNode }) {
  const session = await getSession();
  return (
    <>
      <header className="mb-6">
        <h1>Learning &amp; Evaluation</h1>
        <p className="muted mt-1 max-w-[68ch] text-sm">Whether what agents learned actually helps, how benchmark runs compare, and which self-improvement candidates (Loop C) are waiting for adoption.</p>
      </header>
      <LearningTabs showLoopC={can(session, 'loopc.manage')} />
      {children}
    </>
  );
}
