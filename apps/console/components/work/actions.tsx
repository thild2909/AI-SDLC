'use client';
import { RotateCcw, Send, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';

type Open = null | 'rework' | 'cancel';

/**
 * Work-item lifecycle actions: re-submit to the orchestrator, rework (in_progress after release changes requested, or
 * rolled_back: feedback → re-spec → re-plan → execution in a new lifecycle run), cancel (with reason).
 * Rework / cancel open a small form in a popover under the buttons, so the header never reflows.
 */
export function WorkItemActions({ workItemId, terminal, status }: { workItemId: string; terminal: boolean; status?: string }) {
  const router = useRouter();
  const [msg, setMsg] = useState<string | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const [reason, setReason] = useState('');
  const [feedback, setFeedback] = useState('');
  const start = trpc.workItems.start.useMutation({ onSuccess: () => { setMsg('Submitted.'); router.refresh(); } });
  const cancel = trpc.workItems.cancel.useMutation({ onSuccess: () => { setMsg('Cancelled.'); setOpen(null); router.refresh(); } });
  const rework = trpc.workItems.rework.useMutation({ onSuccess: () => { setMsg('Rework started.'); setOpen(null); setFeedback(''); router.refresh(); } });
  const canRework = status === 'in_progress' || status === 'rolled_back';
  if (terminal) return null;
  const toggle = (o: Exclude<Open, null>) => setOpen((v) => (v === o ? null : o));
  return (
    <div className="relative flex flex-col items-end gap-1.5">
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="btn-secondary !px-3" disabled={start.isPending} onClick={() => { setMsg(null); start.mutate({ id: workItemId }); }}
          title="Send this work item to the orchestrator again">
          <Send className="size-3.5" aria-hidden />Re-submit
        </button>
        {canRework ? (
          <button type="button" className="btn-secondary !px-3" onClick={() => toggle('rework')} aria-expanded={open === 'rework'}>
            <RotateCcw className="size-3.5" aria-hidden />Rework
          </button>
        ) : null}
        <button type="button" className="btn-ghost !px-3 text-red-700 hover:!text-red-800 dark:text-red-400" onClick={() => toggle('cancel')} aria-expanded={open === 'cancel'}>
          <X className="size-3.5" aria-hidden />Cancel
        </button>
      </div>
      {open ? (
        <form className="panel absolute top-full right-0 z-30 mt-2 w-[min(24rem,calc(100vw-2rem))] space-y-3 p-4 shadow-float"
          onSubmit={(e) => {
            e.preventDefault(); setMsg(null);
            if (open === 'rework' && feedback.trim()) rework.mutate({ id: workItemId, feedback: feedback.trim() });
            if (open === 'cancel' && reason.trim()) cancel.mutate({ id: workItemId, reason: reason.trim() });
          }}>
          {open === 'rework' ? (
            <label className="flex flex-col gap-1.5 font-medium">What must change?
              <textarea required autoFocus rows={4} value={feedback} onChange={(e) => setFeedback(e.target.value)} maxLength={8000} className="font-normal" />
            </label>
          ) : (
            <label className="flex flex-col gap-1.5 font-medium">Why cancel this work item?
              <input required autoFocus value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} className="font-normal" />
            </label>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={() => setOpen(null)}>Close</button>
            {open === 'rework'
              ? <button className="btn-brand" disabled={rework.isPending || !feedback.trim()}>Start rework</button>
              : <button className="btn-danger" disabled={cancel.isPending || !reason.trim()}>Cancel work item</button>}
          </div>
        </form>
      ) : null}
      <MutationStatus error={start.error ?? rework.error ?? cancel.error} pending={start.isPending || rework.isPending || cancel.isPending} success={msg} />
    </div>
  );
}
