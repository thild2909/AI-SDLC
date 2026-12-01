'use client';
/** Autopilot on / off for one work item: when on, the platform decides its Inbox items itself (Autonomous mode). */
import { Bot } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';

export function AutopilotToggle({ workItemId, enabled, by, canWrite }: { workItemId: string; enabled: boolean; by: string | null; canWrite: boolean }) {
  const router = useRouter();
  const m = trpc.workItems.setAutopilot.useMutation({ onSuccess: () => router.refresh() });
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${enabled ? 'bg-emerald-100 text-emerald-900 ring-emerald-600/30 dark:bg-emerald-950 dark:text-emerald-200' : 'bg-bubble text-zinc-600 ring-zinc-400/30 dark:bg-bubble-dark dark:text-zinc-300'}`}
        title={enabled ? 'The platform answers questions, approves specs / plans / single-approver releases and resolves escalations by itself. SE4 / two-person approvals stay human.' : 'People decide this work item\'s Inbox items.'}>
        <Bot className="size-3.5" aria-hidden />Autopilot {enabled ? `on${by ? ` · ${by}` : ''}` : 'off'}
      </span>
      {canWrite ? (
        <button type="button" className="btn-ghost text-xs" disabled={m.isPending} onClick={() => m.mutate({ id: workItemId, enabled: !enabled })}>
          {enabled ? 'Turn off' : 'Turn on'}
        </button>
      ) : null}
      <MutationStatus error={m.error} pending={m.isPending} />
    </span>
  );
}
