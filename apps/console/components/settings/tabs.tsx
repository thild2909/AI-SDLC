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
    <nav aria-label="Settings sections" className="mb-6 flex flex-wrap gap-1 border-b border-line dark:border-line-dark">
      {TABS.map(({ href, label, Icon }) => {
        const on = href === '/settings' ? path === href : path.startsWith(href);
        return (
          <Link key={href} href={href} aria-current={on ? 'page' : undefined}
            className="tab">
            <Icon className="size-4" aria-hidden />{label}
          </Link>
        );
      })}
    </nav>
  );
}
