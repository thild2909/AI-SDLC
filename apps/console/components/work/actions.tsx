'use client';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';

/**
 * Work-item lifecycle actions: re-submit to the orchestrator, rework (in_progress after release changes requested, or
 * rolled_back: feedback → re-spec → re-plan → execution in a new lifecycle run), cancel (with reason).
 */
export function WorkItemActions({ workItemId, terminal, status }: { workItemId: string; terminal: boolean; status?: string }) {
  const router = useRouter();
  const [msg, setMsg] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [reason, setReason] = useState('');
  const start = trpc.workItems.start.useMutation({ onSuccess: () => { setMsg('Submitted to the orchestrator.'); router.refresh(); } });
  const cancel = trpc.workItems.cancel.useMutation({ onSuccess: () => { setMsg('Cancelled.'); setConfirm(false); router.refresh(); } });
  const [reworkOpen, setReworkOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const rework = trpc.workItems.rework.useMutation({ onSuccess: () => { setMsg('Rework started: the spec and plan are revised with your feedback.'); setReworkOpen(false); setFeedback(''); router.refresh(); } });
  const canRework = status === 'in_progress' || status === 'rolled_back';
  if (terminal) return null;
  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary" disabled={start.isPending} onClick={() => { setMsg(null); start.mutate({ id: workItemId }); }}>Re-submit</button>
        {canRework ? <button type="button" className="btn-secondary" onClick={() => setReworkOpen((v) => !v)} aria-expanded={reworkOpen}>Rework…</button> : null}
        <button type="button" className="btn-danger" onClick={() => setConfirm((v) => !v)} aria-expanded={confirm}>Cancel…</button>
      </div>
      {reworkOpen ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); setMsg(null); if (feedback.trim()) rework.mutate({ id: workItemId, feedback: feedback.trim() }); }}>
          <label className="flex flex-col gap-1">What must change (required) <textarea required rows={3} value={feedback} onChange={(e) => setFeedback(e.target.value)} maxLength={8000} /></label>
          <button className="btn-brand" disabled={rework.isPending || !feedback.trim()}>Start rework</button>
        </form>
      ) : null}
      {confirm ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); setMsg(null); if (reason.trim()) cancel.mutate({ id: workItemId, reason: reason.trim() }); }}>
          <label className="flex flex-col gap-1">Reason (required) <input required value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} /></label>
          <button className="btn-danger" disabled={cancel.isPending || !reason.trim()}>Confirm cancel</button>
        </form>
      ) : null}
      <MutationStatus error={start.error ?? rework.error ?? cancel.error} pending={start.isPending || rework.isPending || cancel.isPending} success={msg} />
    </div>
  );
}
