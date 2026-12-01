'use client';
import { describeError } from '@/lib/errors';

/** Inline result of a mutation (polite live region). */
export function MutationStatus({ error, success, pending }: { error: unknown; success?: string | null; pending?: boolean }) {
  return (
    <div aria-live="polite" className="text-sm">
      {pending ? <span className="muted">Working…</span> : null}
      {error ? (() => { const e = describeError(error); return <p role="alert" className="text-red-700 dark:text-red-300">{e.title}: {e.message}{e.msnCode ? ` (${e.msnCode})` : ''}</p>; })() : null}
      {!error && !pending && success ? <p className="text-emerald-700 dark:text-emerald-300">{success}</p> : null}
    </div>
  );
}
