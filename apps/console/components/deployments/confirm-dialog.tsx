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
      className="modal">
      <form method="dialog" onSubmit={(e) => { e.preventDefault(); if (!pending && !confirmDisabled) onConfirm(); }}>
        <div className="modal-header"><h2 id={titleId} className="text-title-sm font-semibold">{title}</h2></div>
        <div id={descId} className="modal-body !space-y-3">{children}</div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={pending} autoFocus>Cancel</button>
          <button type="submit" className={danger ? 'btn-danger' : 'btn'} disabled={pending || confirmDisabled}>{pending ? 'Working…' : confirmLabel}</button>
        </div>
      </form>
    </dialog>
  );
}
