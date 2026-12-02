'use client';
/** Sub-navigation of the Learning & Evaluation module. Loop C is listed only for admins (its API is owner/admin only). */
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const TABS = [
  { href: '/learning', label: 'Effectiveness', admin: false },
  { href: '/learning/benchmarks', label: 'Benchmark reports', admin: false },
  { href: '/learning/loop-c', label: 'Loop C candidates', admin: true },
] as const;

export function LearningTabs({ showLoopC }: { showLoopC: boolean }) {
  const path = usePathname() ?? '/learning';
  const current = (href: string) => (href === '/learning' ? path === '/learning' : path.startsWith(href));
  return (
    <div className="mb-6 border-b border-line dark:border-line-dark">
      <nav aria-label="Learning sections" className="-mb-px flex gap-1 overflow-x-auto overflow-y-hidden pb-px">
        {TABS.filter((t) => showLoopC || !t.admin).map((t) => (
          <Link key={t.href} href={t.href} aria-current={current(t.href) ? 'page' : undefined} className="tab">{t.label}</Link>
        ))}
      </nav>
    </div>
  );
}
