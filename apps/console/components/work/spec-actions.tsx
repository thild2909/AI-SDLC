'use client';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';

export function ApproveSpecButton({ specId, version }: { specId: string; version: number }) {
  const router = useRouter();
  const approve = trpc.specs.approve.useMutation({ onSuccess: () => router.refresh() });
  return (
    <div className="flex items-center gap-2">
      <button type="button" className="btn" disabled={approve.isPending} onClick={() => approve.mutate({ specId, version })}>Approve v{version}</button>
      <MutationStatus error={approve.error} pending={approve.isPending} success={approve.data ? `Approved${approve.data.signalled ? ' · orchestrator signalled' : ''}` : null} />
    </div>
  );
}

/** OM3 amendment ledger: modify or remove one AC of an approved version. */
export function AmendForm({ specId, version, acs }: { specId: string; version: number; acs: { acId: string; statement: string }[] }) {
  const router = useRouter();
  const [acId, setAcId] = useState(acs[0]?.acId ?? '');
  const [remove, setRemove] = useState(false);
  const amend = trpc.specs.amend.useMutation({ onSuccess: () => router.refresh() });
  const current = acs.find((a) => a.acId === acId);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const afterText = String(f.get('afterText') ?? '').trim();
    amend.mutate({ specId, amendment: { acId, fromVersion: version, reason: String(f.get('reason') ?? ''), ...(remove ? { remove: true } : { afterText }) } });
  }
  if (!acs.length) return null;
  return (
    <form onSubmit={submit} className="grid gap-2" aria-label="Amend acceptance criterion">
      <label className="flex flex-col gap-1">Acceptance criterion
        <select value={acId} onChange={(e) => setAcId(e.target.value)}>{acs.map((a) => <option key={a.acId} value={a.acId}>{a.acId}</option>)}</select>
      </label>
      {current ? <p className="muted text-xs">Current: {current.statement}</p> : null}
      <label className="flex items-center gap-2"><input type="checkbox" checked={remove} onChange={(e) => setRemove(e.target.checked)} /> Remove this AC</label>
      {!remove ? <label className="flex flex-col gap-1">New statement <textarea name="afterText" required rows={2} defaultValue={current?.statement} key={acId} /></label> : null}
      <label className="flex flex-col gap-1">Reason <input name="reason" required /></label>
      <div className="flex items-center gap-2">
        <button className="btn-secondary" disabled={amend.isPending}>Record amendment</button>
        <MutationStatus error={amend.error} pending={amend.isPending} success={amend.data ? `Amendment ${amend.data.amendmentId} → v${amend.data.toVersion}` : null} />
      </div>
    </form>
  );
}

export function ApprovePlanButton({ planId, profileHash }: { planId: string; profileHash: string }) {
  const router = useRouter();
  const approve = trpc.plans.approve.useMutation({ onSuccess: () => router.refresh() });
  return (
    <div className="flex items-center gap-2">
      <button type="button" className="btn" disabled={approve.isPending} onClick={() => approve.mutate({ id: planId, profileHash })} title={`Binds the approval to profile hash ${profileHash}`}>Approve plan</button>
      <MutationStatus error={approve.error} pending={approve.isPending} />
    </div>
  );
}
