'use client';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import type { ReviewDetail } from '@/lib/reviews';
import { trpc } from '@/lib/trpc/react';

/**
 * Review decision bar. Buttons are rendered from the server-computed permissions (RBAC + approval rules: approver role
 * for T2+, never the author, agents never); the server re-checks every decision.
 */
export function ReviewActions({ detail }: { detail: ReviewDetail }) {
  const router = useRouter();
  const p = detail.permissions;
  const id = detail.changeSet.changeSetId;
  const [body, setBody] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const decide = trpc.reviews.decide.useMutation({ onSuccess: (r) => { setBody(''); setMsg(`Recorded. Change set is ${r.status.replace('_', ' ')}.`); router.refresh(); } });
  const analyze = trpc.reviews.runAnalysis.useMutation({ onSuccess: (r) => { setMsg(r.run.status === 'completed' ? `Analysis done: ${r.findings.length} finding(s).` : `Analysis failed: ${r.run.error ?? ''}`); router.refresh(); } });
  const gates = trpc.reviews.evaluateGates.useMutation({ onSuccess: (r) => { setMsg(r.gates.map((g) => `${g.gate} ${g.status}`).join(' · ')); router.refresh(); } });
  const close = trpc.reviews.close.useMutation({ onSuccess: (r) => { setMsg(`Marked ${r.status}.`); router.refresh(); } });
  const pending = decide.isPending || analyze.isPending || gates.isPending || close.isPending;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {p.canRunAnalysis ? <button type="button" className="btn-secondary" disabled={pending} onClick={() => analyze.mutate({ changeSetId: id })}>Run Code Review Agent</button> : null}
        {p.canRunAnalysis && detail.changeSet.taskId ? <button type="button" className="btn-secondary" disabled={pending} onClick={() => gates.mutate({ changeSetId: id })}>Evaluate G4 / GD</button> : null}
        {p.canClose && detail.changeSet.status === 'approved' ? <button type="button" className="btn-secondary" disabled={pending} onClick={() => close.mutate({ changeSetId: id, status: 'merged' })}>Mark merged</button> : null}
        {p.canClose ? <button type="button" className="btn-ghost" disabled={pending} onClick={() => close.mutate({ changeSetId: id, status: 'closed' })}>Close</button> : null}
      </div>
      {p.canComment || p.canApprove ? (
        <form className="card space-y-2" aria-label="Review decision" onSubmit={(e) => e.preventDefault()}>
          <label className="flex flex-col gap-1 text-sm">Review summary
            <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={2} maxLength={20000} placeholder="Required when requesting changes" />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="btn-brand" disabled={pending || !p.canApprove} title={p.approveBlockedReason ?? undefined} aria-describedby={p.canApprove ? undefined : 'approve-why'}
              onClick={() => decide.mutate({ changeSetId: id, decision: 'approve', ...(body.trim() ? { body } : {}) })}>Approve</button>
            {p.canRequestChanges ? <button type="button" className="btn-danger" disabled={pending || !body.trim()} onClick={() => decide.mutate({ changeSetId: id, decision: 'request_changes', body })}>Request changes</button> : null}
            {p.canComment ? <button type="button" className="btn-secondary" disabled={pending || !body.trim()} onClick={() => decide.mutate({ changeSetId: id, decision: 'comment', body })}>Comment</button> : null}
            {!p.canApprove && p.approveBlockedReason ? <span id="approve-why" className="muted text-xs">Approve unavailable: {p.approveBlockedReason}</span> : null}
          </div>
        </form>
      ) : null}
      <MutationStatus error={decide.error ?? analyze.error ?? gates.error ?? close.error} pending={pending} success={msg} />
    </div>
  );
}
