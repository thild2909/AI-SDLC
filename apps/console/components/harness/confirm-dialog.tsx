'use client';
/**
 * In-page confirm dialog for operator actions (native <dialog> + showModal: focus trap, Esc closes, inert background).
 * Collects the reason (and intervention reason code) that the platform records with the intervention.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { INTERVENTION_REASONS, humanize } from '@/lib/format';

export interface ConfirmValues { reason: string; reasonCode: (typeof INTERVENTION_REASONS)[number] }

export function HarnessConfirmDialog({ open, title, description, confirmLabel, danger, pending, reasonLabel = 'Reason (recorded with the intervention)', minReason = 3,
  defaultReasonCode = 'OTHER', onConfirm, onClose, children }: {
  open: boolean; title: string; description: ReactNode; confirmLabel: string; danger?: boolean; pending?: boolean; reasonLabel?: string; minReason?: number;
  defaultReasonCode?: ConfirmValues['reasonCode']; onConfirm: (v: ConfirmValues) => void; onClose: () => void; children?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId(); const descId = useId(); const reasonId = useId(); const codeId = useId();
  const [reason, setReason] = useState('');
  const [code, setCode] = useState<ConfirmValues['reasonCode']>(defaultReasonCode);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) { setReason(''); setCode(defaultReasonCode); d.showModal(); }
    if (!open && d.open) d.close();
  }, [open, defaultReasonCode]);
  const tooShort = reason.trim().length < minReason;
  return (
    <dialog ref={ref} aria-labelledby={titleId} aria-describedby={descId} onClose={onClose} onCancel={(e) => { e.preventDefault(); if (!pending) onClose(); }}
      className="w-[min(36rem,calc(100vw-2rem))] rounded-xl border border-zinc-200 bg-white p-0 text-zinc-900 shadow-xl backdrop:bg-zinc-950/50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100">
      <form method="dialog" className="flex flex-col gap-4 p-5" onSubmit={(e) => { e.preventDefault(); if (!pending && !tooShort) onConfirm({ reason: reason.trim(), reasonCode: code }); }}>
        <h2 id={titleId} className="text-base font-semibold">{title}</h2>
        <div id={descId} className="space-y-2 text-sm">{description}</div>
        {children}
        <label htmlFor={reasonId} className="flex flex-col gap-1">{reasonLabel}
          <textarea id={reasonId} rows={3} maxLength={2000} required={minReason > 0} value={reason} onChange={(e) => setReason(e.target.value)} aria-invalid={reason.length > 0 && tooShort} />
        </label>
        <label htmlFor={codeId} className="flex flex-col gap-1">Intervention reason
          <select id={codeId} value={code} onChange={(e) => setCode(e.target.value as ConfirmValues['reasonCode'])}>
            {INTERVENTION_REASONS.map((r) => <option key={r} value={r}>{humanize(r)}</option>)}
          </select>
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={pending} autoFocus>Cancel</button>
          <button type="submit" className={danger ? 'btn-danger' : 'btn'} disabled={pending || tooShort}>{pending ? 'Working…' : confirmLabel}</button>
        </div>
      </form>
    </dialog>
  );
}
