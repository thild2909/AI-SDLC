/** Presentational primitives (server- and client-safe; no hooks). */
import type { ReactNode } from 'react';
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
      {label ?? (value ? humanize(value) : '—')}
    </span>
  );
}
/** Risk tier / side-effect class / proof level chip (keeps the code as-is, coloured by severity). */
export function Level({ value, title }: { value: string | null | undefined; title?: string }) {
  const t = severityTone(value);
  return <span title={title} className={`inline-flex rounded px-1.5 py-0.5 font-mono text-xs font-semibold ring-1 ring-inset ${TONE_BADGE[t]}`}>{value ?? '—'}</span>;
}

export function KeyValues({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="muted font-medium">{k}</dt>
          <dd className="min-w-0 break-words">{v ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="muted rounded-md border border-dashed border-slate-300 p-4 text-center text-sm dark:border-slate-700">{children}</p>;
}

export function ErrorPanel({ error, context }: { error: ErrorView; context?: string }) {
  return (
    <div role="alert" className="rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100">
      <p className="font-semibold">{error.title}{context ? ` — ${context}` : ''}</p>
      <p className="mt-1 break-words">{error.message}</p>
      <p className="mt-1 font-mono text-xs opacity-80">{error.code}{error.msnCode ? ` · ${error.msnCode}` : ''}{error.retryable ? ' · retryable' : ''}</p>
    </div>
  );
}

export function Notice({ tone = 'info', children }: { tone?: Tone; children: ReactNode }) {
  return <div role="status" className={`rounded-md px-3 py-2 text-sm ring-1 ring-inset ${TONE_BADGE[tone]}`}>{children}</div>;
}

export function Time({ iso }: { iso: string | null | undefined }) {
  if (!iso) return <span className="muted">—</span>;
  return <time dateTime={iso} className="whitespace-nowrap">{formatDateTime(iso)}</time>;
}

export function Mono({ children, title }: { children: ReactNode; title?: string }) {
  return <span className="mono break-all" title={title}>{children}</span>;
}

export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div aria-busy="true" aria-live="polite" className="space-y-2">
      <span className="sr-only">Loading…</span>
      {Array.from({ length: lines }, (_, i) => <div key={i} className="h-4 animate-pulse rounded bg-slate-200 dark:bg-slate-800" style={{ width: `${90 - i * 12}%` }} />)}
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
      <pre className="max-h-96 overflow-auto rounded-md bg-slate-100 p-3 font-mono text-xs whitespace-pre-wrap break-words dark:bg-slate-800">{text}</pre>
    </figure>
  );
}
