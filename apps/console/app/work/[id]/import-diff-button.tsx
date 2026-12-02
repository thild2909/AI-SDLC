'use client';
/** Imports a task's harness workspace diff as a change set (reviews.ingestHarness) so it shows in the Result section. */
import { useRouter } from 'next/navigation';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';

export function ImportDiffButton({ taskId, label }: { taskId: string; label: string }) {
  const router = useRouter();
  const ingest = trpc.reviews.ingestHarness.useMutation({ onSuccess: () => router.refresh() });
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button type="button" className="btn-secondary !px-2.5 !py-1 text-xs" disabled={ingest.isPending} onClick={() => ingest.mutate({ taskId })}>
        {label}
      </button>
      <MutationStatus error={ingest.error} pending={ingest.isPending} success={ingest.isSuccess ? 'Imported.' : null} />
    </span>
  );
}
