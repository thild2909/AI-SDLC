'use client';
import { useRouter } from 'next/navigation';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';

/** Re-evaluates the tier's task gates from stored evidence (no waivers from the console). */
export function EvaluateGatesButton({ taskId }: { taskId: string }) {
  const router = useRouter();
  const ev = trpc.tasks.evaluateGates.useMutation({ onSuccess: () => router.refresh() });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className="btn-secondary" disabled={ev.isPending} onClick={() => ev.mutate({ id: taskId, gates: undefined, waivers: undefined })}>Re-evaluate gates</button>
      <MutationStatus error={ev.error} pending={ev.isPending} success={ev.data ? `${ev.data.allPassed ? 'All requested gates passed' : 'Not all gates passed'} · summary ${ev.data.summaryHash.slice(0, 12)}…` : null} />
    </div>
  );
}
