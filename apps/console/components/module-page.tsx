/**
 * Layout for modules of the target UI/UX architecture. When the platform has no API for a module yet, the page shows
 * the planned capabilities and where the data will come from — never placeholder numbers that look real.
 */
import { ArrowRight, CircleDashed, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';

export interface Capability { title: string; detail: string; Icon?: LucideIcon }

/** `Icon` is accepted for callers' sake but no longer drawn: page headers are text-only (ChatGPT/OpenAI style). */
export function ModuleHeader({ layer, title, subtitle, actions }: { layer: string; title: string; subtitle: string; Icon: LucideIcon; actions?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-start gap-x-6 gap-y-3">
      <div className="min-w-0 flex-1">
        <p className="eyebrow">{layer}</p>
        <h1 className="mt-0.5 text-title-lg tracking-tight">{title}</h1>
        <p className="muted mt-1 max-w-[72ch] text-body leading-6">{subtitle}</p>
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

export function NotConnected({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="mb-6 flex gap-3 rounded-xl border border-dashed border-zinc-200 p-4 text-body leading-6 dark:border-white/15">
      <CircleDashed className="mt-[3px] size-4 shrink-0 text-zinc-500" aria-hidden />
      <div>{children}</div>
    </div>
  );
}

export function CapabilityGrid({ title, items }: { title: string; items: Capability[] }) {
  return (
    <section className="mb-8" aria-label={title}>
      <h2 className="mb-3 text-body font-semibold">{title}</h2>
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {items.map((c) => (
          <li key={c.title} className="panel p-4">
            {c.Icon ? <span className="icon-tile mb-4"><c.Icon className="size-[18px]" strokeWidth={1.75} aria-hidden /></span> : null}
            <p className="text-body font-semibold">{c.title}</p>
            <p className="muted mt-1 text-sm leading-relaxed">{c.detail}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function RelatedLinks({ links }: { links: { href: string; label: string; detail: string }[] }) {
  return (
    <section aria-label="Available now">
      <h2 className="mb-3 text-body font-semibold">Available now</h2>
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {links.map((l) => (
          <li key={l.href}>
            <Link href={l.href} className="panel group flex items-center gap-3 p-4 text-inherit no-underline transition-colors hover:border-zinc-300 hover:no-underline dark:hover:border-zinc-700">
              <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{l.label}</span><span className="muted block text-xs">{l.detail}</span></span>
              <ArrowRight className="size-4 text-zinc-400 transition group-hover:translate-x-0.5 group-hover:text-ink dark:group-hover:text-white" aria-hidden />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
