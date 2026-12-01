'use client';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, DataBlock, Empty, Notice } from '@/components/ui';
import type { AgentMode } from '@/lib/nav';
import { orderFindings, principalLabel, severityCounts, type ReviewDetail, type ReviewFinding } from '@/lib/reviews';
import { trpc } from '@/lib/trpc/react';

const SEV_TONE: Record<string, 'bad' | 'warn' | 'info' | 'muted'> = { critical: 'bad', high: 'bad', medium: 'warn', low: 'info', info: 'muted' };

/**
 * Code Review Agent findings with Apply / Reject. Apply turns the suggested patch into a PROPOSED revision; in
 * Supervised mode the human applying it confirms in a dialog (the proposal becomes current); proposals made by agents
 * wait for a human (Confirm / Discard). Reject requires a reason, which is captured as review feedback in memory.
 */
export function FindingsPanel({ detail, canApply, canConfirm }: { detail: ReviewDetail; canApply: boolean; canConfirm: boolean }) {
  const router = useRouter();
  const [mode, setMode] = useState<AgentMode>('supervised');
  const [msg, setMsg] = useState<string | null>(null);
  const confirm = trpc.reviews.confirmProposal.useMutation({ onSuccess: (r) => { setMsg(`Revision ${r.currentRevision} is now current.`); router.refresh(); } });
  const discard = trpc.reviews.discardProposal.useMutation({ onSuccess: () => { setMsg('Proposal discarded.'); router.refresh(); } });
  const findings = orderFindings(detail.findings);
  const counts = severityCounts(detail.findings);
  const run = detail.latestRun;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {run ? (
          <>
            <Badge value={run.status} /> <span className="muted">Analysis of r{run.revision}</span>
            <Badge value={run.llmStatus === 'completed' ? 'passed' : run.llmStatus} label={`LLM pass: ${run.llmStatus}`} />
            {run.summary && (run.summary as { guardUsed?: boolean }).guardUsed === false ? <Badge value="warn" label="guard unreachable, local analyzers used" tone="warn" /> : null}
          </>
        ) : <span className="muted">No analysis run for this revision yet.</span>}
        <span className="ml-auto flex gap-1">{Object.entries(counts).map(([s, n]) => (n ? <Badge key={s} value={s} tone={SEV_TONE[s]} label={`${n} ${s}`} /> : null))}</span>
      </div>
      {run?.error ? <Notice tone="warn">{run.error}</Notice> : null}
      {detail.proposals.length ? (
        <section aria-labelledby="h-proposals" className="card space-y-2">
          <h3 id="h-proposals" className="font-semibold">Pending proposals</h3>
          {detail.proposals.map((p) => (
            <div key={p.revision} className="flex flex-wrap items-center gap-2 text-sm">
              <span>Revision {p.revision} (from finding {p.findingId ?? '-'}) by {principalLabel(p.createdBy)}: +{p.stats.additions} −{p.stats.deletions}</span>
              {canConfirm ? <button type="button" className="btn" disabled={confirm.isPending} onClick={() => confirm.mutate({ changeSetId: detail.changeSet.changeSetId, revision: p.revision })}>Confirm</button> : <span className="muted text-xs">awaiting a human confirmation</span>}
              {canApply ? <button type="button" className="btn-ghost" disabled={discard.isPending} onClick={() => discard.mutate({ changeSetId: detail.changeSet.changeSetId, revision: p.revision })}>Discard</button> : null}
            </div>
          ))}
          <MutationStatus error={confirm.error ?? discard.error} pending={confirm.isPending || discard.isPending} success={msg} />
        </section>
      ) : null}
      {canApply ? (
        <div role="radiogroup" aria-label="Apply mode" className="flex flex-wrap items-center gap-2 text-sm">
          <span className="eyebrow">Apply mode</span>
          {(['supervised', 'autonomous'] as const).map((m) => (
            <label key={m} className="flex items-center gap-1"><input type="radio" name="apply-mode" checked={mode === m} onChange={() => setMode(m)} /> {m === 'supervised' ? 'Supervised (I confirm the new revision)' : 'Propose only (confirm later)'}</label>
          ))}
        </div>
      ) : null}
      {findings.length === 0 ? <Empty>No findings for this revision.</Empty> : (
        <ul className="space-y-3">{findings.map((f) => <FindingCard key={f.findingId} f={f} canApply={canApply} mode={mode} />)}</ul>
      )}
    </div>
  );
}

function FindingCard({ f, canApply, mode }: { f: ReviewFinding; canApply: boolean; mode: AgentMode }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const apply = trpc.reviews.applyFinding.useMutation({ onSuccess: (r) => { setConfirming(false); setMsg(r.confirmed ? `Applied: revision ${r.proposalRevision} is current.` : `Proposed as revision ${r.proposalRevision}.`); router.refresh(); } });
  const reject = trpc.reviews.rejectFinding.useMutation({ onSuccess: (r) => { setRejecting(false); setMsg(r.memoryRef ? 'Rejected; feedback captured in memory.' : `Rejected (memory capture failed: ${r.memoryError ?? 'unknown'}).`); router.refresh(); } });
  return (
    <li className="card space-y-2" aria-label={`${f.severity} finding: ${f.title}`}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge value={f.severity} tone={SEV_TONE[f.severity]} label={f.severity} />
        <Badge value={f.category} tone="muted" label={f.category} />
        <Badge value={f.source} tone="info" label={f.source === 'llm' ? 'LLM' : f.source} />
        <strong>{f.title}</strong>
        <span className="mono muted">{f.filePath}{f.line ? `:${f.line}` : ''}</span>
        <span className="mono muted text-[10px]">{f.ruleId}</span>
        {f.status !== 'open' ? <Badge value={f.status === 'applied' ? 'passed' : f.status === 'proposed' ? 'pending' : f.status} label={f.status} /> : null}
      </div>
      <p className="whitespace-pre-wrap text-sm">{f.rationale}</p>
      {f.suggestedPatch ? <DataBlock value={f.suggestedPatch} label="Suggested patch" /> : null}
      {f.status === 'rejected' ? <p className="muted text-xs">Rejected by {principalLabel(f.decidedBy ?? '')}: {f.rejectionReason}</p> : null}
      {canApply && f.status === 'open' ? (
        <div className="flex flex-wrap gap-2">
          {f.suggestedPatch ? <button type="button" className="btn-secondary" onClick={() => (mode === 'supervised' ? setConfirming(true) : apply.mutate({ findingId: f.findingId, mode: 'autonomous' }))}>Apply…</button> : null}
          <button type="button" className="btn-ghost" aria-expanded={rejecting} onClick={() => setRejecting((v) => !v)}>Reject…</button>
        </div>
      ) : null}
      {confirming ? (
        <div role="dialog" aria-modal="false" aria-labelledby={`apply-${f.findingId}`} className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950">
          <p id={`apply-${f.findingId}`} className="font-medium">Create a new revision with this patch and make it current?</p>
          <p className="muted text-xs">Approvals given on the current revision will no longer count (they are revision-scoped).</p>
          <div className="mt-2 flex gap-2">
            <button type="button" className="btn" disabled={apply.isPending} onClick={() => apply.mutate({ findingId: f.findingId, mode: 'supervised', confirm: true })}>Confirm apply</button>
            <button type="button" className="btn-ghost" onClick={() => setConfirming(false)}>Cancel</button>
          </div>
        </div>
      ) : null}
      {rejecting ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); reject.mutate({ findingId: f.findingId, reason }); }}>
          <label className="flex min-w-64 flex-1 flex-col gap-1 text-xs">Reason (fed to the agent's memory)<input value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} maxLength={2000} /></label>
          <button className="btn-danger" disabled={reject.isPending || reason.trim().length < 3}>Reject</button>
        </form>
      ) : null}
      <MutationStatus error={apply.error ?? reject.error} pending={apply.isPending || reject.isPending} success={msg} />
    </li>
  );
}
