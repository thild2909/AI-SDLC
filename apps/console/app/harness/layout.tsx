import { Boxes } from 'lucide-react';
import type { ReactNode } from 'react';
import { ModuleHeader } from '@/components/module-page';
import { HarnessTabs } from '@/components/harness/tabs';

export const dynamic = 'force-dynamic';

export default function HarnessLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <ModuleHeader layer="AI Operations & Control" title="Harness" Icon={Boxes}
        subtitle="How agents execute: live sessions in attested sandboxes, the Observe → Reason → Act → Verify → Attribute → Recover loop, checkpoints and operator controls, budgets, tool policies per tier and the points where a human decides." />
      <HarnessTabs />
      {children}
    </>
  );
}
