'use client';
/** Incident actions: acknowledge, mitigate, resolve (with resolution), file the bug work item, re-run the RCA, roll back the suspected release. */
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ConfirmDialog } from '@/components/deployments/confirm-dialog';
import { MutationStatus } from '@/components/mutation-status';
import type { IncidentActions } from '@/lib/monitoring';

type Action = 'acknowledge' | 'mitigate' | 'resolve' | 'createBug' | 'analyze' | 'rollback';

async function post(incidentId: string, action: Action, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/monitoring/incidents/${encodeURIComponent(incidentId)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...body }) });
  const json = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown>; error?: { message: string; data?: unknown } };
  if (!res.ok || json.error) throw Object.assign(new Error(json.error?.message ?? `request failed (${res.status})`), { data: json.error?.data ?? null });
  return json.data ?? {};
}

export function IncidentActionsPanel({ incidentId, actions, bugWorkItemId, rollbackTarget }: {
  incidentId: string; actions: IncidentActions; bugWorkItemId: string | null;
  rollbackTarget: { releaseId: string; version: string | null; environmentName: string | null; suggested: boolean; isCurrent: boolean } | null;
}) {
  const router = useRouter();
  const [pending, setPending] = useState<Action | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [dialog, setDialog] = useState<null | 'resolve' | 'rollback'>(null);
  const [text, setText] = useState('');

  const run = async (action: Action, body: Record<string, unknown> = {}, done?: (r: Record<string, unknown>) => string) => {
    setPending(action); setError(null); setMsg(null);
    try {
      const r = await post(incidentId, action, body);
      setMsg(done ? done(r) : 'Done.'); setDialog(null); setText('');
      router.refresh();
    } catch (e) { setError(e); } finally { setPending(null); }
  };
  const any = Object.values(actions).some(Boolean);
  if (!any) return bugWorkItemId ? null : <p className="muted text-sm">You can read this incident; acting on it needs the member role or higher.</p>;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {actions.acknowledge ? <button type="button" className="btn" disabled={!!pending} onClick={() => run('acknowledge', {}, () => 'Acknowledged: you own this incident.')}>Acknowledge</button> : null}
        {actions.mitigate ? <button type="button" className="btn-secondary" disabled={!!pending} onClick={() => run('mitigate', {}, () => 'Marked as mitigated.')}>Mark mitigated</button> : null}
        {actions.resolve ? <button type="button" className="btn-secondary" disabled={!!pending} onClick={() => { setText(''); setDialog('resolve'); }}>Resolve…</button> : null}
        {actions.createBug ? <button type="button" className="btn-secondary" disabled={!!pending} onClick={() => run('createBug', {}, (r) => `Bug work item ${String(r.workItemId)} ${r.created ? 'filed in the backlog' : 'already existed'}.`)}>Create bug work item</button> : null}
        {actions.analyze ? <button type="button" className="btn-secondary" disabled={!!pending} onClick={() => run('analyze', {}, () => 'Root cause analysis recomputed.')}>Re-run RCA</button> : null}
        {actions.rollback && rollbackTarget ? (
          <button type="button" className={rollbackTarget.suggested ? 'btn-danger' : 'btn-secondary'} disabled={!!pending || !rollbackTarget.isCurrent} title={rollbackTarget.isCurrent ? undefined : 'The suspected release is no longer the one running on this environment'}
            onClick={() => { setText(''); setDialog('rollback'); }}>Roll back {rollbackTarget.version ?? 'suspected release'}…</button>
        ) : null}
      </div>
      {bugWorkItemId ? <p className="text-sm">Bug work item: <Link href={`/work/${encodeURIComponent(bugWorkItemId)}`} className="mono">{bugWorkItemId}</Link></p> : null}
      <MutationStatus error={error} pending={!!pending} success={msg} />

      <ConfirmDialog open={dialog === 'resolve'} title="Resolve incident?" confirmLabel="Resolve" danger={false} pending={pending === 'resolve'} confirmDisabled={!text.trim()}
        onClose={() => setDialog(null)} onConfirm={() => run('resolve', { resolution: text }, () => 'Incident resolved.')}>
        <p>A resolved incident is closed for good: if the signal fires again, a new incident is opened.</p>
        <label className="flex flex-col gap-1">Resolution (what fixed it)
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={2000} required />
        </label>
      </ConfirmDialog>
      <ConfirmDialog open={dialog === 'rollback'} title={`Roll back ${rollbackTarget?.version ?? 'the suspected release'}?`} confirmLabel="Request rollback" pending={pending === 'rollback'} confirmDisabled={!text.trim()}
        onClose={() => setDialog(null)} onConfirm={() => run('rollback', { reason: text }, (r) => `Rollback requested (workflow ${String(r.workflowId)}).`)}>
        <p>This starts the release&apos;s recorded rollback plan on <strong>{rollbackTarget?.environmentName ?? 'the environment'}</strong> through the deployments module. It is never done automatically.</p>
        <label className="flex flex-col gap-1">Reason (recorded with the rollback and on the incident)
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} maxLength={2000} required />
        </label>
      </ConfirmDialog>
    </div>
  );
}
