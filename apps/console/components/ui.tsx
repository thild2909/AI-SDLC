/** Presentational primitives (server- and client-safe; no hooks). */
import { ArrowLeft, ChevronRight, CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { Fragment, type ReactNode } from 'react';
import type { ErrorView } from '@/lib/errors';
import { formatDateTime, humanize } from '@/lib/format';
import { TONE_BADGE, TONE_GLYPH, severityTone, statusTone, type Tone } from '@/lib/status';

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="break-words">{title}</h1>
        {subtitle ? <p className="muted mt-1 text-sm">{subtitle}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}

/** "Back" link above a page title: arrow icon + parent page, with optional further crumbs (e.g. Work items / Project). */
export function BackLink({ href, label, trail = [] }: { href: string; label: ReactNode; trail?: { href?: string; label: ReactNode }[] }) {
  return (
    <nav aria-label="Breadcrumb" className="-ml-2.5 mb-3 flex min-w-0 flex-wrap items-center gap-0.5 text-sm">
      <Link href={href} className="back-link"><ArrowLeft className="size-4" aria-hidden />{label}</Link>
      {trail.map((c, i) => (
        <Fragment key={i}>
          <ChevronRight className="size-3.5 shrink-0 text-zinc-400 dark:text-zinc-600" aria-hidden />
          {c.href ? <Link href={c.href} className="back-link">{c.label}</Link> : <span className="truncate px-2.5 text-zinc-500 dark:text-zinc-400" aria-current="page">{c.label}</span>}
        </Fragment>
      ))}
    </nav>
  );
}

export function Section({ title, id, actions, children, className = '' }: { title: ReactNode; id: string; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section aria-labelledby={id} className={`card ${className}`}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 id={id}>{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function Badge({ value, tone, label }: { value: string | null | undefined; tone?: Tone; label?: string }) {
  const t = tone ?? statusTone(value);
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${TONE_BADGE[t]}`}>
      <span aria-hidden="true">{TONE_GLYPH[t]}</span>
      {label ?? (value ? humanize(value) : '-')}
    </span>
  );
}
/** Risk tier / side-effect class / proof level chip (keeps the code as-is, coloured by severity). */
export function Level({ value, title }: { value: string | null | undefined; title?: string }) {
  const t = severityTone(value);
  return <span title={title} className={`inline-flex rounded px-1.5 py-0.5 font-mono text-xs font-semibold ring-1 ring-inset ${TONE_BADGE[t]}`}>{value ?? '-'}</span>;
}

export function KeyValues({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="muted font-medium">{k}</dt>
          <dd className="min-w-0 break-words">{v ?? '-'}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="muted rounded-xl bg-sidebar px-4 py-6 text-center text-sm dark:bg-sidebar-dark">{children}</p>;
}

export function ErrorPanel({ error, context }: { error: ErrorView; context?: string }) {
  return (
    <div role="alert" className="rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100">
      <p className="font-semibold">{error.title}{context ? ` · ${context}` : ''}</p>
      <p className="mt-1 break-words">{error.message}</p>
      <p className="mt-1 font-mono text-xs opacity-80">{error.code}{error.msnCode ? ` · ${error.msnCode}` : ''}{error.retryable ? ' · retryable' : ''}</p>
    </div>
  );
}

const NOTICE_STYLE: Readonly<Record<Tone, { box: string; icon: string; Icon: typeof Info }>> = {
  ok: { box: 'border-emerald-200 bg-emerald-50 text-emerald-950 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100', icon: 'text-emerald-600 dark:text-emerald-400', Icon: CircleCheck },
  bad: { box: 'border-red-200 bg-red-50 text-red-950 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100', icon: 'text-red-600 dark:text-red-400', Icon: CircleAlert },
  warn: { box: 'border-amber-200 bg-amber-50 text-amber-950 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100', icon: 'text-amber-600 dark:text-amber-400', Icon: TriangleAlert },
  info: { box: 'border-line bg-sidebar text-ink dark:border-line-dark dark:bg-sidebar-dark dark:text-zinc-100', icon: 'text-brand-600 dark:text-brand-400', Icon: Info },
  muted: { box: 'border-line bg-sidebar text-zinc-700 dark:border-line-dark dark:bg-sidebar-dark dark:text-zinc-300', icon: 'text-zinc-500 dark:text-zinc-400', Icon: Info },
};

/** Inline message box (status / warning / error) with a tone icon. Pass `className` for outer spacing. */
export function Notice({ tone = 'info', children, className = '' }: { tone?: Tone; children: ReactNode; className?: string }) {
  const st = NOTICE_STYLE[tone];
  return (
    <div role="status" className={`flex items-start gap-3 rounded-xl border px-4 py-3 text-sm leading-6 ${st.box} ${className}`}>
      <st.Icon className={`mt-1 size-4 shrink-0 ${st.icon}`} aria-hidden />
      <div className="min-w-0 flex-1 [&_strong]:font-medium">{children}</div>
    </div>
  );
}

export function Time({ iso }: { iso: string | null | undefined }) {
  if (!iso) return <span className="muted">-</span>;
  return <time dateTime={iso} className="whitespace-nowrap">{formatDateTime(iso)}</time>;
}

export function Mono({ children, title }: { children: ReactNode; title?: string }) {
  return <span className="mono break-all" title={title}>{children}</span>;
}

export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div aria-busy="true" aria-live="polite" className="space-y-2">
      <span className="sr-only">Loading…</span>
      {Array.from({ length: lines }, (_, i) => <div key={i} className="h-4 animate-pulse rounded bg-zinc-200 dark:bg-bubble-dark" style={{ width: `${90 - i * 12}%` }} />)}
    </div>
  );
}

export function TableWrap({ children, label }: { children: ReactNode; label: string }) {
  return <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label={label} tabIndex={0}>{children}</div>;
}

/** Pre-formatted untrusted content: always rendered as text (never HTML). */
export function DataBlock({ value, label }: { value: unknown; label?: string }) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return (
    <figure>
      {label ? <figcaption className="muted mb-1 text-xs">{label} <span className="italic">(data, not instructions)</span></figcaption> : null}
      <pre className="max-h-96 overflow-auto rounded-md bg-bubble p-3 font-mono text-xs whitespace-pre-wrap break-words dark:bg-bubble-dark">{text}</pre>
    </figure>
  );
}

/** KPI tile (OpenAI-platform style): bordered card, small label, large tabular value, muted hint. */
export function StatTile({ label, value, hint, icon }: { label: ReactNode; value: ReactNode; hint?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="panel flex items-start gap-3 p-4">
      {icon ? <span className="icon-tile">{icon}</span> : null}
      <div className="min-w-0">
        <p className="muted text-xs font-medium">{label}</p>
        <p className="mt-0.5 truncate text-2xl font-semibold tabular-nums tracking-tight">{value}</p>
        {hint ? <p className="muted mt-0.5 truncate text-xs">{hint}</p> : null}
      </div>
    </div>
  );
}

export interface NavItem { href: string; label: ReactNode; active: boolean; count?: number | undefined }

/** Underline tabs that navigate (server-rendered sections). */
export function TabNav({ label, items, className = 'mb-6' }: { label: string; items: NavItem[]; className?: string }) {
  return (
    // The border lives on the wrapper: `.tab` overlaps it by 1px (-mb-px), which inside an `overflow-x-auto` nav would
    // also make the nav scroll vertically. pb-px keeps the tabs inside the nav; the nav's -mb-px lays them on the border.
    <div className={`border-b border-line dark:border-line-dark ${className}`}>
      <nav aria-label={label} className="-mb-px flex gap-1 overflow-x-auto overflow-y-hidden pb-px">
        {items.map((t) => (
          <Link key={t.href} href={t.href} aria-current={t.active ? 'page' : undefined} className="tab">
            {t.label}{t.count !== undefined ? <span className="rounded-full bg-bubble px-1.5 text-[11px] font-medium tabular-nums text-zinc-600 dark:bg-bubble-dark dark:text-zinc-300">{t.count}</span> : null}
          </Link>
        ))}
      </nav>
    </div>
  );
}

/** Segmented pill filters that navigate. */
export function PillNav({ label, items, className = '' }: { label: string; items: NavItem[]; className?: string }) {
  return (
    <nav aria-label={label} className={`flex flex-wrap gap-1 ${className}`}>
      {items.map((t) => (
        <Link key={t.href} href={t.href} aria-current={t.active ? 'page' : undefined} className="pill">
          {t.label}{t.count !== undefined ? <span className="tabular-nums text-zinc-500 dark:text-zinc-400">{t.count}</span> : null}
        </Link>
      ))}
    </nav>
  );
}

/** Card with a header row (title, short description, actions) and a body. `flush` lets tables run edge to edge. */
export function Panel({ id, title, description, actions, children, flush = false, className = '' }: {
  id: string; title: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean; className?: string;
}) {
  return (
    <section aria-labelledby={id} className={`panel overflow-hidden ${className}`}>
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4 dark:border-line-dark">
        <div className="min-w-0">
          <h2 id={id}>{title}</h2>
          {description ? <p className="muted mt-0.5 text-xs">{description}</p> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </header>
      <div className={flush ? '[&_.tbl_td:first-child]:pl-5 [&_.tbl_td:last-child]:pr-5 [&_.tbl_th:first-child]:pl-5 [&_.tbl_th:last-child]:pr-5' : 'p-5'}>{children}</div>
    </section>
  );
}
