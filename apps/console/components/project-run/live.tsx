'use client';
/** Live parts of the project run page: auto-refresh while the run is active, and the cancel action. */
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { runSignature } from '@/lib/project-run';
import { trpc } from '@/lib/trpc/react';

/** Polls the run view (every 10 s while active) and re-renders the server page when it changes. */
export function RunAutoRefresh({ projectId, runId, signature, active }: { projectId: string; runId: string; signature: string; active: boolean }) {
  const router = useRouter();
  const q = trpc.projectRuns.get.useQuery({ projectId, runId }, { refetchInterval: active ? 10_000 : false, refetchIntervalInBackground: false, enabled: active });
  const last = useRef(signature);
  useEffect(() => { last.current = signature; }, [signature]);
  useEffect(() => {
    if (!q.data) return;
    const now = runSignature(q.data);
    if (now !== last.current) { last.current = now; router.refresh(); }
  }, [q.data, router]);
  return active ? <span className="muted text-xs" aria-live="polite">{q.isFetching ? 'Updating…' : 'Live, refreshes every 10 s'}</span> : null;
}

export function CancelRunButton({ projectId }: { projectId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const cancel = trpc.projectRuns.cancel.useMutation({ onSuccess: () => { setOpen(false); router.refresh(); } });
  if (!open) return <button type="button" className="btn-secondary" onClick={() => setOpen(true)}>Cancel run</button>;
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => { e.preventDefault(); cancel.mutate({ projectId, ...(reason.trim() ? { reason: reason.trim() } : {}) }); }}
    >
      <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} placeholder="Reason (optional)" aria-label="Reason for cancelling" className="w-56" />
      <button className="btn-danger" disabled={cancel.isPending}>Stop the run</button>
      <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>Keep running</button>
      <MutationStatus error={cancel.error} pending={cancel.isPending} />
    </form>
  );
}
