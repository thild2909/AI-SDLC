import { Boxes } from 'lucide-react';
import type { ReactNode } from 'react';
import { ModuleHeader } from '@/components/module-page';
import { HarnessTabs } from '@/components/harness/tabs';

export const dynamic = 'force-dynamic';

export default function HarnessLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <ModuleHeader layer="AI Operations & Control" title="Harness" Icon={Boxes}
        subtitle="How agents run: live sessions, checkpoints, budgets and tool policies per risk tier." />
      <HarnessTabs />
      {children}
    </>
  );
}
