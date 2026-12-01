'use client';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { INTERVENTION_REASONS, humanize } from '@/lib/format';
import { trpc } from '@/lib/trpc/react';

/** Steering = a recorded intervention (docs/06 §8) + `task.steer_requested` event. */
export function SteerForm({ taskId, disabled }: { taskId: string; disabled?: boolean }) {
  const router = useRouter();
  const utils = trpc.useUtils();
  const [done, setDone] = useState<string | null>(null);
  const steer = trpc.tasks.steer.useMutation({
    onSuccess: async () => { setDone('Steering recorded.'); await utils.tasks.events.invalidate({ id: taskId }); router.refresh(); },
  });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const reason = String(f.get('reason') ?? '');
    setDone(null);
    steer.mutate({ id: taskId, message: String(f.get('message') ?? ''), ...(reason ? { reason: reason as (typeof INTERVENTION_REASONS)[number] } : {}) });
    e.currentTarget.reset();
  }
  return (
    <form onSubmit={submit} className="grid gap-2" aria-label={`Steer task ${taskId}`}>
      <label className="flex flex-col gap-1">Instruction to the agent <textarea name="message" required rows={3} maxLength={10000} disabled={disabled} /></label>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1">Reason
          <select name="reason" defaultValue="AGENT_WRONG_APPROACH" disabled={disabled}>{INTERVENTION_REASONS.map((r) => <option key={r} value={r}>{humanize(r)}</option>)}</select>
        </label>
        <button className="btn" disabled={disabled || steer.isPending}>Steer</button>
      </div>
      <MutationStatus error={steer.error} pending={steer.isPending} success={done} />
    </form>
  );
}
