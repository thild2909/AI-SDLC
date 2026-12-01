/**
 * Layout for modules of the target UI/UX architecture. When the platform has no API for a module yet, the page shows
 * the planned capabilities and where the data will come from — never placeholder numbers that look real.
 */
import { ArrowRight, CircleDashed, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';

export interface Capability { title: string; detail: string; Icon?: LucideIcon }

export function ModuleHeader({ layer, title, subtitle, Icon, actions }: { layer: string; title: string; subtitle: string; Icon: LucideIcon; actions?: ReactNode }) {
  return (
    <header className="mb-8 flex flex-wrap items-start gap-4">
      <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-gradient-to-br from-brand-500 via-indigo-500 to-pink-500 text-white shadow-md"><Icon className="size-5" aria-hidden /></span>
      <div className="min-w-0 flex-1">
        <p className="eyebrow">{layer}</p>
        <h1 className="mt-0.5">{title}</h1>
        <p className="muted mt-1 max-w-3xl text-sm">{subtitle}</p>
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}

export function NotConnected({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="mb-6 flex gap-3 rounded-xl border border-dashed border-zinc-300 bg-white/60 p-4 text-sm dark:border-zinc-700 dark:bg-zinc-900/60">
      <CircleDashed className="mt-0.5 size-4 shrink-0 text-zinc-500" aria-hidden />
      <div>{children}</div>
    </div>
  );
}

export function CapabilityGrid({ title, items }: { title: string; items: Capability[] }) {
  return (
    <section className="mb-8" aria-label={title}>
      <h2 className="mb-3">{title}</h2>
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {items.map((c) => (
          <li key={c.title} className="panel p-4">
            <p className="flex items-center gap-2 text-sm font-semibold">{c.Icon ? <c.Icon className="size-4 text-brand-600 dark:text-brand-400" aria-hidden /> : null}{c.title}</p>
            <p className="muted mt-1 text-xs leading-relaxed">{c.detail}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function RelatedLinks({ links }: { links: { href: string; label: string; detail: string }[] }) {
  return (
    <section aria-label="Available now">
      <h2 className="mb-3">Available now</h2>
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {links.map((l) => (
          <li key={l.href}>
            <Link href={l.href} className="panel group flex items-center gap-3 p-4 text-inherit no-underline transition hover:shadow-md hover:no-underline">
              <span className="min-w-0 flex-1"><span className="block text-sm font-semibold">{l.label}</span><span className="muted block text-xs">{l.detail}</span></span>
              <ArrowRight className="size-4 text-zinc-400 transition group-hover:translate-x-0.5 group-hover:text-brand-600" aria-hidden />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
