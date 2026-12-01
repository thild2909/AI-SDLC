'use client';
/** Sub-navigation of the Harness module. */
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const TABS = [
  { href: '/harness', label: 'Runtime & sessions' },
  { href: '/harness/policies', label: 'Tool policies & approvals' },
  { href: '/harness/budgets', label: 'Budgets' },
] as const;

export function HarnessTabs() {
  const path = usePathname() ?? '/harness';
  const current = (href: string) => (href === '/harness' ? path === '/harness' || path.startsWith('/harness/sessions') : path.startsWith(href));
  return (
    <nav aria-label="Harness sections" className="mb-6 flex flex-wrap gap-1 border-b border-line dark:border-line-dark">
      {TABS.map((t) => (
        <Link key={t.href} href={t.href} aria-current={current(t.href) ? 'page' : undefined}
          className="tab">
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
