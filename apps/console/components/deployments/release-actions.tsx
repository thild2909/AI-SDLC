'use client';
/** Release actions: submit/promote, approve or reject (Inbox decision), cancel, rollback with the recorded plan. */
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import type { ReleaseActions, SubmitTarget } from '@/lib/deployments';
import { trpc } from '@/lib/trpc/react';
import { ConfirmDialog } from './confirm-dialog';

export interface RollbackOption { environmentId: string; environmentName: string; deploymentId: string; strategy: string; toVersion: string | null; steps: string[] }

export function ReleaseActionsPanel({ releaseId, version, actions, targets, pendingApproval, rollbackOptions }: {
  releaseId: string; version: string; actions: ReleaseActions; targets: SubmitTarget[];
  pendingApproval: { inboxItemId: string | null; progress: string; environmentName: string } | null; rollbackOptions: RollbackOption[];
}) {
  const router = useRouter();
  const [msg, setMsg] = useState<string | null>(null);
  const firstAllowed = targets.find((t) => t.allowed)?.environmentId ?? '';
  const [envId, setEnvId] = useState(firstAllowed);
  const [rationale, setRationale] = useState('');
  const [dialog, setDialog] = useState<null | 'cancel' | 'rollback' | 'reject'>(null);
  const [rbEnv, setRbEnv] = useState(rollbackOptions[0]?.environmentId ?? '');
  const [reason, setReason] = useState('');
  const done = (m: string) => { setMsg(m); setDialog(null); router.refresh(); };
  const submit = trpc.deployments.releases.submit.useMutation({ onSuccess: (r) => done(`Submitted to ${r.environmentName ?? 'the environment'}: the release workflow runs pre-checks and requests approval.`) });
  const decide = trpc.deployments.releases.decide.useMutation({ onSuccess: (r) => done(r.awaitingSecondApprover ? 'Approval recorded — waiting for a second, different approver.' : 'Decision recorded.') });
  const cancel = trpc.deployments.releases.cancel.useMutation({ onSuccess: () => done('Cancellation requested.') });
  const rollback = trpc.deployments.releases.rollback.useMutation({ onSuccess: (r) => done(`Rollback started (${r.plan?.strategy ?? 'plan'}).`) });
  const target = targets.find((t) => t.environmentId === envId);
  const rb = rollbackOptions.find((o) => o.environmentId === rbEnv) ?? rollbackOptions[0];
  const error = submit.error ?? decide.error ?? cancel.error ?? rollback.error;
  const pending = submit.isPending || decide.isPending || cancel.isPending || rollback.isPending;

  if (!actions.submit && !actions.decide && !actions.cancel && !actions.rollback) {
    return actions.reasons.length ? <p className="muted text-sm">{actions.reasons.join(' ')}</p> : null;
  }
  return (
    <div className="space-y-4">
      {actions.submit ? (
        <form className="flex flex-wrap items-end gap-2" aria-label="Submit release" onSubmit={(e) => { e.preventDefault(); setMsg(null); if (envId) submit.mutate({ id: releaseId, environmentId: envId }); }}>
          <label className="flex flex-col gap-1 text-sm">Deploy to
            <select value={envId} onChange={(e) => setEnvId(e.target.value)} aria-describedby="submit-hint">
              <option value="" disabled>Choose an environment</option>
              {targets.map((t) => <option key={t.environmentId} value={t.environmentId} disabled={!t.allowed}>{t.name} ({t.kind}){t.allowed ? '' : ` — ${t.reason}`}</option>)}
            </select>
          </label>
          <button className="btn" disabled={!envId || !target?.allowed || pending}>Submit for deployment</button>
          <p id="submit-hint" className="muted w-full text-xs">Environments follow the promotion path; pre-checks (gates of every work item, tier limit, freeze windows) run on submit and again in the workflow.</p>
        </form>
      ) : null}

      {actions.decide && pendingApproval ? (
        <form className="space-y-2" aria-label="Approve release" onSubmit={(e) => { e.preventDefault(); setMsg(null); decide.mutate({ id: releaseId, decision: 'approve', rationale }); }}>
          <p className="text-sm">Approval for <strong>{pendingApproval.environmentName}</strong>: {pendingApproval.progress}.{' '}
            {pendingApproval.inboxItemId ? <Link href="/inbox?kind=approval&status=open" title={pendingApproval.inboxItemId}>Open in Inbox</Link> : null}</p>
          <label className="flex flex-col gap-1 text-sm">Rationale (recorded with your decision)
            <textarea value={rationale} onChange={(e) => setRationale(e.target.value)} rows={2} maxLength={2000} required />
          </label>
          <div className="flex flex-wrap gap-2">
            <button className="btn" disabled={!rationale.trim() || pending}>Approve</button>
            <button type="button" className="btn-danger" disabled={!rationale.trim() || pending} onClick={() => setDialog('reject')}>Reject…</button>
          </div>
          <p className="muted text-xs">You cannot approve a release you submitted; production and T3+ releases need two different approvers.</p>
        </form>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {actions.rollback && rb ? <button type="button" className="btn-danger" onClick={() => { setReason(''); setDialog('rollback'); }}>Roll back…</button> : null}
        {actions.cancel ? <button type="button" className="btn-secondary" onClick={() => setDialog('cancel')}>Cancel release…</button> : null}
      </div>
      <MutationStatus error={error} pending={pending} success={msg} />

      <ConfirmDialog open={dialog === 'reject'} title={`Reject ${version}?`} confirmLabel="Reject release" pending={decide.isPending} onClose={() => setDialog(null)}
        onConfirm={() => decide.mutate({ id: releaseId, decision: 'reject', rationale })}>
        <p>A rejection is final for this run: the release workflow stops and the release can be fixed and submitted again.</p>
        <p className="muted">Rationale: “{rationale}”</p>
      </ConfirmDialog>
      <ConfirmDialog open={dialog === 'cancel'} title={`Cancel ${version}?`} confirmLabel="Cancel release" pending={cancel.isPending} onClose={() => setDialog(null)}
        onConfirm={() => cancel.mutate({ id: releaseId })}>
        <p>A draft is cancelled immediately; a run waiting for approval is cancelled through its workflow. Running deployments cannot be cancelled — roll them back instead.</p>
      </ConfirmDialog>
      <ConfirmDialog open={dialog === 'rollback'} title={`Roll back ${version}?`} confirmLabel="Roll back now" pending={rollback.isPending} confirmDisabled={!reason.trim() || !rb}
        onClose={() => setDialog(null)} onConfirm={() => rb && rollback.mutate({ id: releaseId, environmentId: rb.environmentId, reason })}>
        {rollbackOptions.length > 1 ? (
          <label className="flex flex-col gap-1">Environment
            <select value={rbEnv} onChange={(e) => setRbEnv(e.target.value)}>{rollbackOptions.map((o) => <option key={o.environmentId} value={o.environmentId}>{o.environmentName}</option>)}</select>
          </label>
        ) : null}
        {rb ? (
          <div>
            <p className="font-medium">Recorded rollback plan ({rb.strategy.replace(/_/g, ' ')}{rb.toVersion ? ` → ${rb.toVersion}` : ''}) on {rb.environmentName}:</p>
            <ol className="ml-5 list-decimal">{rb.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
          </div>
        ) : null}
        <label className="flex flex-col gap-1">Reason (recorded in the rollback record)
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={2000} required />
        </label>
      </ConfirmDialog>
    </div>
  );
}
