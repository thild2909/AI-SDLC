'use client';
/** Small client helpers shared by the admin tabs. */
import { useState, type ReactNode } from 'react';
import { ErrorPanel, Skeleton } from '@/components/ui';
import { describeError } from '@/lib/errors';

/** Loading / error / content switch for a tRPC query. */
export function QueryState<T>({ q, label, children }: { q: { isLoading: boolean; error: unknown; data: T | undefined }; label: string; children: (data: T) => ReactNode }) {
  if (q.isLoading) return <Skeleton lines={4} />;
  if (q.error) return <ErrorPanel error={describeError(q.error)} context={label} />;
  if (q.data === undefined) return null;
  return <>{children(q.data)}</>;
}

/** A secret shown exactly once, with a copy button. */
export function ShownOnce({ label, value, onDismiss }: { label: string; value: string; onDismiss: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div role="status" className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-700 dark:bg-amber-950">
      <p className="font-semibold">{label} — copy it now, it will not be shown again.</p>
      <code className="mono block break-all rounded bg-white p-2 text-xs dark:bg-zinc-900">{value}</code>
      <div className="flex gap-2">
        <button type="button" className="btn-secondary" onClick={() => { void navigator.clipboard?.writeText(value).then(() => setCopied(true)); }}>{copied ? 'Copied' : 'Copy'}</button>
        <button type="button" className="btn-ghost" onClick={onDismiss}>Done</button>
      </div>
    </div>
  );
}

/** Confirm-before-acting button (keyboard accessible; no window.confirm, which the CSP-friendly UI avoids). */
export function ConfirmButton({ label, confirmLabel, onConfirm, disabled, danger = true }: { label: string; confirmLabel: string; onConfirm: () => void; disabled?: boolean; danger?: boolean }) {
  const [armed, setArmed] = useState(false);
  if (!armed) return <button type="button" className={danger ? 'btn-ghost text-red-700 dark:text-red-300' : 'btn-ghost'} disabled={disabled} onClick={() => setArmed(true)}>{label}</button>;
  return (
    <span className="inline-flex items-center gap-1">
      <button type="button" className={danger ? 'btn-danger' : 'btn'} disabled={disabled} onClick={() => { setArmed(false); onConfirm(); }}>{confirmLabel}</button>
      <button type="button" className="btn-ghost" onClick={() => setArmed(false)}>Cancel</button>
    </span>
  );
}
