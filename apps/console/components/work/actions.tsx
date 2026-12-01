'use client';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';

/** Work-item lifecycle actions: re-submit to the orchestrator, cancel (with reason). */
export function WorkItemActions({ workItemId, terminal }: { workItemId: string; terminal: boolean }) {
  const router = useRouter();
  const [msg, setMsg] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [reason, setReason] = useState('');
  const start = trpc.workItems.start.useMutation({ onSuccess: () => { setMsg('Submitted to the orchestrator.'); router.refresh(); } });
  const cancel = trpc.workItems.cancel.useMutation({ onSuccess: () => { setMsg('Cancelled.'); setConfirm(false); router.refresh(); } });
  if (terminal) return null;
  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary" disabled={start.isPending} onClick={() => { setMsg(null); start.mutate({ id: workItemId }); }}>Re-submit</button>
        <button type="button" className="btn-danger" onClick={() => setConfirm((v) => !v)} aria-expanded={confirm}>Cancel…</button>
      </div>
      {confirm ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); setMsg(null); if (reason.trim()) cancel.mutate({ id: workItemId, reason: reason.trim() }); }}>
          <label className="flex flex-col gap-1">Reason (required) <input required value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} /></label>
          <button className="btn-danger" disabled={cancel.isPending || !reason.trim()}>Confirm cancel</button>
        </form>
      ) : null}
      <MutationStatus error={start.error ?? cancel.error} pending={start.isPending || cancel.isPending} success={msg} />
    </div>
  );
}
