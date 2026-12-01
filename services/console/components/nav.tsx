'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';

const LINKS: { href: string; label: string }[] = [
  { href: '/', label: 'Dashboard' },
  { href: '/work', label: 'Work items' },
  { href: '/inbox', label: 'Inbox' },
  { href: '/evidence', label: 'Evidence' },
  { href: '/projects', label: 'Projects' },
  { href: '/policies', label: 'Policies' },
  { href: '/audit', label: 'Audit' },
  { href: '/memory', label: 'Memory' },
];

export function Nav({ subject, mode, roles }: { subject: string | null; mode: string | null; roles: string[] }) {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const active = (href: string) => (href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`));
  return (
    <nav aria-label="Main" className="border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 md:min-h-screen md:w-56 md:shrink-0 md:border-b-0 md:border-r">
      <div className="flex items-center justify-between px-4 py-3">
        <Link href="/" className="font-semibold text-slate-900 no-underline dark:text-slate-100">MSN AI SDLC</Link>
        <button type="button" className="btn-secondary md:hidden" aria-expanded={open} aria-controls="main-nav" onClick={() => setOpen((v) => !v)}>Menu</button>
      </div>
      <ul id="main-nav" className={`${open ? 'block' : 'hidden'} space-y-0.5 px-2 pb-3 md:block`}>
        {LINKS.map((l) => (
          <li key={l.href}>
            <Link
              href={l.href}
              aria-current={active(l.href) ? 'page' : undefined}
              onClick={() => setOpen(false)}
              className={`block rounded-md px-3 py-2 text-sm no-underline ${active(l.href) ? 'bg-indigo-50 font-semibold text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200' : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'}`}
            >{l.label}</Link>
          </li>
        ))}
      </ul>
      <div className="hidden border-t border-slate-200 px-4 py-3 text-xs dark:border-slate-800 md:block">
        {subject ? (
          <>
            <p className="font-medium break-all">{subject}</p>
            <p className="muted">{mode === 'dev' ? 'dev token' : 'OIDC'} · {roles.join(', ') || 'no roles'}</p>
          </>
        ) : <p className="muted">Not signed in</p>}
      </div>
    </nav>
  );
}
