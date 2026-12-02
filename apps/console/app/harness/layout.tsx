import type { ReactNode } from 'react';
import { HarnessTabs } from '@/components/harness/tabs';

export const dynamic = 'force-dynamic';

export default function HarnessLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="mb-6">
        <h1 className="text-title-lg">Harness</h1>
        <p className="muted mt-1 max-w-[68ch] text-sm">Where agents run: each task gets a sandboxed session that observes, reasons, acts and verifies under tool policies and a budget.</p>
      </header>
      <HarnessTabs />
      {children}
    </>
  );
}
