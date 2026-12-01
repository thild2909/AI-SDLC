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
    <nav aria-label="Harness sections" className="mb-6 flex flex-wrap gap-1 border-b border-zinc-200 dark:border-zinc-800">
      {TABS.map((t) => (
        <Link key={t.href} href={t.href} aria-current={current(t.href) ? 'page' : undefined}
          className={`-mb-px border-b-2 px-3 py-2 text-sm no-underline ${current(t.href) ? 'border-brand-600 font-semibold text-zinc-900 dark:text-zinc-100' : 'border-transparent text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100'}`}>
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
