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
    <div role="status" className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm dark:border-amber-700 dark:bg-amber-950/60">
      <p className="font-medium">{label}</p>
      <p className="muted text-xs">Copy it now. It will not be shown again.</p>
      <code className="mono block break-all rounded-lg border border-amber-200 bg-white p-2.5 text-xs dark:border-amber-800 dark:bg-canvas-dark">{value}</code>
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

/** Round initials avatar for users and service accounts. */
export function Avatar({ name, bot = false }: { name: string; bot?: boolean }) {
  const initials = name.split(/[\s._@-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join('') || '?';
  return (
    <span aria-hidden className={`grid size-8 shrink-0 place-items-center rounded-full text-xs font-medium ${bot ? 'border border-dashed border-zinc-300 text-zinc-500 dark:border-zinc-600 dark:text-zinc-400' : 'bg-bubble text-zinc-700 dark:bg-bubble-dark dark:text-zinc-200'}`}>{initials}</span>
  );
}

/** Inline form that opens from a header button ("Invite user", "New team"…). */
export function Drawer({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  if (!open) return null;
  return (
    <section aria-label={title} className="panel mb-6 p-5">
      <div className="mb-4 flex items-center justify-between gap-2">
        <h3 className="text-base">{title}</h3>
        <button type="button" className="btn-ghost" onClick={onClose}>Close</button>
      </div>
      {children}
    </section>
  );
}

/** Checkbox chips for picking roles. */
export function RolePicker({ name, options, defaults }: { name: string; options: readonly string[]; defaults: readonly string[] }) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((r) => (
        <label key={r} className="chip cursor-pointer has-[:checked]:border-ink has-[:checked]:bg-hover has-[:checked]:text-ink dark:has-[:checked]:border-zinc-300 dark:has-[:checked]:bg-hover-dark dark:has-[:checked]:text-white">
          <input type="checkbox" name={`${name}-${r}`} defaultChecked={defaults.includes(r)} className="sr-only" />{r}
        </label>
      ))}
    </div>
  );
}
