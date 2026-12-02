'use client';
/**
 * Sidebar account row + popover menu (Claude/ChatGPT-style): identity header → profile, personalisation, account &
 * security, settings, administration (RBAC), theme (light / dark / system), help, sign out. Opens upward from the sidebar footer; closes on outside click, Escape and navigation.
 * Arrow keys move between items (WAI-ARIA menu pattern).
 */
import { ChevronRight, CircleUserRound, LifeBuoy, LogIn, LogOut, Monitor, Moon, Settings, Settings2, ShieldCheck, Sparkles, Sun, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { canAccessRoute } from '@/lib/permissions';
import { useTheme, type ThemePref } from '@/lib/theme';
import { trpc } from '@/lib/trpc/react';

export function initials(name: string): string {
  const parts = name.replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
  const s = parts.length > 1 ? `${parts[0]![0]}${parts.at(-1)![0]}` : (parts[0] ?? '?').slice(0, 1);
  return s.toUpperCase();
}

/** Primary role shown under the name (like a plan badge): the strongest one the caller holds. */
export function primaryRole(roles: string[]): string {
  for (const r of ['platform-admin', 'admin', 'lead', 'approver', 'auditor', 'member']) if (roles.includes(r)) return r;
  return roles[0] ?? 'no roles';
}

export function UserAvatar({ name, size = 'sm' }: { name: string; size?: 'sm' | 'md' | 'xl' }) {
  const cls = size === 'xl' ? 'size-28 text-4xl' : size === 'md' ? 'size-8 text-xs' : 'size-7 text-[11px]';
  return <span className={`grid shrink-0 place-items-center rounded-full bg-zinc-700 font-semibold text-zinc-50 dark:bg-zinc-200 dark:text-ink ${cls}`} aria-hidden>{initials(name)}</span>;
}

const HELP: { href: string; label: string }[] = [
  { href: '/account#h-access', label: 'My roles & permissions' },
  { href: '/settings/system', label: 'System status & connections' },
  { href: '/audit', label: 'Audit trail' },
];

export function UserMenu({ subject, mode, roles, collapsed }: { subject: string | null; mode: string | null; roles: string[]; collapsed: boolean }) {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const me = trpc.admin.me.useQuery(undefined, { enabled: !!subject, staleTime: 60_000, retry: false });
  const name = me.data?.displayName ?? subject ?? '';
  const theme = useTheme();

  useEffect(() => { setOpen(false); setHelp(false); }, [path]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', away);
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  if (!subject) {
    return (
      <div className="shrink-0 border-t border-line p-2 dark:border-line-dark">
        <Link href="/login" className={`side-link ${collapsed ? 'md:justify-center md:px-0' : ''}`}>
          <LogIn className="size-[18px]" aria-hidden /><span className={collapsed ? 'md:sr-only' : ''}>Sign in</span>
        </Link>
      </div>
    );
  }

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    const items = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') { e.preventDefault(); if (help) setHelp(false); else { setOpen(false); trigger.current?.focus(); } }
    else if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); items.at(-1)?.focus(); }
  }

  const dev = mode === 'dev';
  return (
    <div ref={root} className="relative shrink-0 border-t border-line p-2 dark:border-line-dark">
      {open ? (
        <div ref={menu} role="menu" aria-label="Account" onKeyDown={onKey} onClick={(e) => { if ((e.target as HTMLElement).closest('a')) setOpen(false); }}
          className="absolute bottom-full left-2 z-50 mb-1 w-[244px] rounded-2xl border border-line bg-canvas p-1.5 text-sm text-ink shadow-float dark:border-line-dark dark:bg-canvas-dark dark:text-zinc-100">
          <Item href="/profile" icon={null} trailing={<ChevronRight className="size-4 text-zinc-400" aria-hidden />}>
            <UserAvatar name={name} />
            <span className="min-w-0 flex-1 leading-tight"><span className="block truncate font-medium">{name}</span><span className="block truncate text-xs text-zinc-500">{primaryRole(roles)}</span></span>
          </Item>
          <Sep />
          <Item href="/settings/assistant" icon={Sparkles}>Personalization</Item>
          <Item href="/profile" icon={CircleUserRound}>Profile</Item>
          <Item href="/account" icon={ShieldCheck}>Account & security</Item>
          <Item href="/settings" icon={Settings}>Settings</Item>
          {canAccessRoute({ roles }, '/admin') ? <Item href="/admin" icon={Settings2}>Administration</Item> : null}
          <Sep />
          <ThemeSwitch value={theme.pref} onChange={theme.set} />
          <Sep />
          <div className="relative" onMouseLeave={() => setHelp(false)}>
            <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={help} className={ITEM} onMouseEnter={() => setHelp(true)} onClick={() => setHelp((v) => !v)}
              onKeyDown={(e) => { if (e.key === 'ArrowRight') { e.preventDefault(); setHelp(true); } }}>
              <LifeBuoy className="size-[18px] shrink-0" strokeWidth={1.75} aria-hidden /><span className="flex-1 text-left">Help</span><ChevronRight className="size-4 text-zinc-400" aria-hidden />
            </button>
            {help ? (
              <div role="menu" aria-label="Help" className="absolute bottom-0 left-full z-50 ml-1 w-56 rounded-xl border border-line bg-canvas p-1.5 shadow-float dark:border-line-dark dark:bg-canvas-dark">
                {HELP.filter((h) => canAccessRoute({ roles }, h.href.split('#')[0]!)).map((h) => <Item key={h.href} href={h.href} icon={null}>{h.label}</Item>)}
              </div>
            ) : null}
          </div>
          {dev ? (
            <div role="menuitem" aria-disabled="true" tabIndex={-1} className={`${ITEM} cursor-default opacity-60`} title="Dev tokens are configured on the console server; there is no session to end.">
              <LogOut className="size-[18px] shrink-0" strokeWidth={1.75} aria-hidden /><span className="flex-1">Sign out <span className="text-xs">(dev token)</span></span>
            </div>
          ) : (
            <form method="post" action="/api/auth/logout">
              <button role="menuitem" className={ITEM}><LogOut className="size-[18px] shrink-0" strokeWidth={1.75} aria-hidden /><span className="flex-1 text-left">Sign out</span></button>
            </form>
          )}
        </div>
      ) : null}

      <button ref={trigger} type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)} title={collapsed ? name : undefined}
        className={`flex w-full items-center gap-2.5 rounded-lg p-2 text-left transition-colors hover:bg-hover dark:hover:bg-hover-dark ${open ? 'bg-hover dark:bg-hover-dark' : ''} ${collapsed ? 'md:justify-center' : ''}`}>
        <UserAvatar name={name} />
        <span className={`min-w-0 flex-1 leading-tight ${collapsed ? 'md:hidden' : ''}`}>
          <span className="block truncate text-[13.5px] font-medium text-ink dark:text-zinc-50">{name}</span>
          <span className="block truncate text-xs text-zinc-500 dark:text-zinc-400">{dev ? `dev token · ${primaryRole(roles)}` : primaryRole(roles)}</span>
        </span>
      </button>
    </div>
  );
}

const ITEM = 'flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-ink no-underline outline-none hover:bg-hover hover:no-underline focus-visible:bg-hover dark:text-zinc-100 dark:hover:bg-hover-dark dark:focus-visible:bg-hover-dark';

function Item({ href, icon: Icon, trailing, children }: { href: string; icon: LucideIcon | null; trailing?: ReactNode; children: ReactNode }) {
  return (
    <Link href={href} role="menuitem" className={ITEM}>
      {Icon ? <Icon className="size-[18px] shrink-0" strokeWidth={1.75} aria-hidden /> : null}
      {typeof children === 'string' ? <span className="flex-1">{children}</span> : children}
      {trailing}
    </Link>
  );
}

function Sep() { return <div role="separator" className="mx-2.5 my-1.5 border-t border-line dark:border-line-dark" />; }

const THEMES: { id: ThemePref; label: string; Icon: LucideIcon }[] = [
  { id: 'light', label: 'Light', Icon: Sun },
  { id: 'dark', label: 'Dark', Icon: Moon },
  { id: 'system', label: 'System', Icon: Monitor },
];

/** Appearance: three-way segmented control (light / dark / follow the OS). */
function ThemeSwitch({ value, onChange }: { value: ThemePref; onChange: (p: ThemePref) => void }) {
  return (
    <div className="flex items-center gap-3 px-2.5 py-1.5">
      <span className="flex-1 text-zinc-600 dark:text-zinc-300">Theme</span>
      <div role="radiogroup" aria-label="Theme" className="flex rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-950">
        {THEMES.map(({ id, label, Icon }) => (
          <button key={id} type="button" role="radio" aria-checked={value === id} aria-label={label} title={label} onClick={() => onChange(id)}
            className={`grid size-7 place-items-center rounded-md transition-colors ${value === id ? 'bg-canvas text-ink shadow-card dark:bg-hover-dark dark:text-zinc-50' : 'text-zinc-500 hover:text-ink dark:text-zinc-400 dark:hover:text-zinc-50'}`}>
            <Icon className="size-4" strokeWidth={1.75} aria-hidden />
          </button>
        ))}
      </div>
    </div>
  );
}
