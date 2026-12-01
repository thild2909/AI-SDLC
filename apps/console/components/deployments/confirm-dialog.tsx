'use client';
/**
 * In-page modal confirmation (native <dialog> + showModal: focus trap, Esc to cancel, inert background). Used for
 * destructive deployment actions instead of window.confirm.
 */
import { useEffect, useId, useRef, type ReactNode } from 'react';

export function ConfirmDialog({ open, title, children, confirmLabel, onConfirm, onClose, pending = false, danger = true, confirmDisabled = false }: {
  open: boolean; title: string; children: ReactNode; confirmLabel: string; onConfirm: () => void; onClose: () => void; pending?: boolean; danger?: boolean; confirmDisabled?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId(); const descId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} aria-labelledby={titleId} aria-describedby={descId} onClose={onClose} onCancel={(e) => { e.preventDefault(); if (!pending) onClose(); }}
      className="w-[min(36rem,calc(100vw-2rem))] rounded-xl border border-zinc-200 bg-white p-0 text-zinc-900 shadow-xl backdrop:bg-zinc-950/50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100">
      <form method="dialog" className="flex flex-col gap-4 p-5" onSubmit={(e) => { e.preventDefault(); if (!pending && !confirmDisabled) onConfirm(); }}>
        <h2 id={titleId} className="text-base font-semibold">{title}</h2>
        <div id={descId} className="space-y-3 text-sm">{children}</div>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={pending} autoFocus>Cancel</button>
          <button type="submit" className={danger ? 'btn-danger' : 'btn'} disabled={pending || confirmDisabled}>{pending ? 'Working…' : confirmLabel}</button>
        </div>
      </form>
    </dialog>
  );
}
