'use client';
import { Bot, Cpu, LayoutGrid, Server } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const TABS = [
  { href: '/settings', label: 'Overview', Icon: LayoutGrid },
  { href: '/settings/models', label: 'AI providers', Icon: Cpu },
  { href: '/settings/assistant', label: 'Workspace assistant', Icon: Bot },
  { href: '/settings/system', label: 'System & connections', Icon: Server },
] as const;

export function SettingsTabs() {
  const path = usePathname();
  return (
    <nav aria-label="Settings sections" className="mb-6 flex flex-wrap gap-1 border-b border-zinc-200 dark:border-zinc-800">
      {TABS.map(({ href, label, Icon }) => {
        const on = href === '/settings' ? path === href : path.startsWith(href);
        return (
          <Link key={href} href={href} aria-current={on ? 'page' : undefined}
            className={`-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm no-underline hover:no-underline ${on ? 'border-brand-600 font-medium text-zinc-900 dark:border-brand-400 dark:text-white' : 'border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'}`}>
            <Icon className="size-4" aria-hidden />{label}
          </Link>
        );
      })}
    </nav>
  );
}
