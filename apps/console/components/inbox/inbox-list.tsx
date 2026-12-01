'use client';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, DataBlock, Empty, ErrorPanel, Level, Mono, Skeleton, Time } from '@/components/ui';
import { AnswerText } from '@/components/work/answer-text';
import { optionNeedsText } from '@/lib/work';
import { describeError } from '@/lib/errors';
import { INTERVENTION_REASONS, humanize } from '@/lib/format';
import { trpc } from '@/lib/trpc/react';
import type { DecideInput, InboxItem } from '@/lib/trpc/types';

type Kind = 'question' | 'approval' | 'escalation';
type Status = 'open' | 'decided' | 'expired';

export function InboxList({ kind, status, canWrite, canApprove, principal }: { kind: Kind | undefined; status: Status; canWrite: boolean; canApprove: boolean; principal: string | null }) {
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const q = trpc.inbox.list.useQuery({ ...(kind ? { kind } : {}), status, limit: 25, ...(cursor ? { cursor } : {}) }, { refetchInterval: 10_000 });
  if (q.isLoading) return <div className="card"><Skeleton lines={5} /></div>;
  if (q.error) return <ErrorPanel error={describeError(q.error)} context="inbox.list" />;
  const items = q.data?.items ?? [];
  return (
    <div className="space-y-4">
      {items.length === 0 ? <Empty>Nothing here{status === 'open' ? ' — the inbox is clear' : ''}.</Empty> : items.map((i) => <InboxCard key={i.inboxItemId} item={i} canWrite={canWrite} canApprove={canApprove} principal={principal} />)}
      <div className="flex gap-2">
        {cursor ? <button type="button" className="btn-secondary" onClick={() => setCursor(undefined)}>First page</button> : null}
        {q.data?.nextCursor ? <button type="button" className="btn-secondary" onClick={() => setCursor(q.data!.nextCursor ?? undefined)}>Next page</button> : null}
      </div>
    </div>
  );
}

function Header({ item }: { item: InboxItem }) {
  const overdue = item.status === 'open' && new Date(item.slaDueAt).getTime() < Date.now();
  return (
    <header className="mb-3 flex flex-wrap items-center gap-2">
      <Badge value={item.kind} tone={item.kind === 'escalation' ? 'bad' : item.kind === 'approval' ? 'warn' : 'info'} />
      <Badge value={item.status} />
      {item.escalationLevel > 0 ? <Badge value="escalated" label={`Escalation level ${item.escalationLevel}`} /> : null}
      {overdue ? <Badge value="failed" label="SLA overdue" /> : null}
      <h2 className="min-w-0 flex-1 text-base">{item.title}</h2>
      <span className="muted text-xs">created <Time iso={item.createdAt} /> · SLA <Time iso={item.slaDueAt} /></span>
      <span className="w-full text-xs">
        {item.workItemId ? <>work item <Link href={`/work/${encodeURIComponent(item.workItemId)}`} className="mono">{item.workItemId}</Link> </> : null}
        {item.taskId && !item.taskId.startsWith('wi:') ? <>· task <Link href={`/tasks/${encodeURIComponent(item.taskId)}`} className="mono">{item.taskId}</Link></> : null}
      </span>
    </header>
  );
}

function useDecide() {
  const utils = trpc.useUtils();
  return trpc.inbox.decide.useMutation({ onSuccess: () => utils.inbox.list.invalidate() });
}

function InboxCard({ item, canWrite, canApprove, principal }: { item: InboxItem; canWrite: boolean; canApprove: boolean; principal: string | null }) {
  return (
    <article className="card" aria-label={`${item.kind}: ${item.title}`}>
      <Header item={item} />
      {item.kind === 'question' ? <QuestionBody item={item} canWrite={canWrite} /> : item.kind === 'approval' ? <ApprovalBody item={item} canApprove={canApprove} principal={principal} /> : <EscalationBody item={item} canWrite={canWrite} />}
    </article>
  );
}

function Options({ name, options, recommended, value, onChange, disabled }: { name: string; options: { id: string; label: string; description?: string | undefined }[]; recommended: string | null; value: string; onChange: (v: string) => void; disabled: boolean }) {
  if (!options.length) return null;
  return (
    <fieldset className="space-y-1">
      <legend className="mb-1 text-sm font-medium">Options</legend>
      {options.map((o) => (
        <label key={o.id} className="flex items-start gap-2">
          <input type="radio" name={name} value={o.id} checked={value === o.id} onChange={() => onChange(o.id)} disabled={disabled} className="mt-1" />
          <span>{o.label}{o.id === recommended ? <span className="ml-2 rounded bg-indigo-100 px-1.5 text-xs font-semibold text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200">Recommended</span> : null}
            {o.description ? <span className="muted block text-xs">{o.description}</span> : null}</span>
        </label>
      ))}
    </fieldset>
  );
}

function QuestionBody({ item, canWrite }: { item: Extract<InboxItem, { kind: 'question' }>; canWrite: boolean }) {
  const q = item.question;
  const [opt, setOpt] = useState(q.recommendedOptionId ?? '');
  const decide = useDecide();
  const open = item.status === 'open';
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const text = String(new FormData(e.currentTarget).get('answer') ?? '').trim();
    decide.mutate({ id: item.inboxItemId, decision: { decision: 'answer', ...(opt ? { optionId: opt } : {}), ...(text ? { answer: text } : {}) } });
  }
  return (
    <div className="space-y-2">
      <p className="font-medium">{q.text} {q.blocking ? <Badge value="blocking" tone="bad" /> : null}</p>
      {!open ? <p className="text-sm">Answer: <strong>{q.answer ?? '—'}</strong></p> : (
        <form onSubmit={submit} className="space-y-2">
          <Options name={`q-${item.inboxItemId}`} options={q.options} recommended={q.recommendedOptionId} value={opt} onChange={setOpt} disabled={!canWrite} />
          {q.recommendationRationale ? <p className="muted text-xs">Why recommended: {q.recommendationRationale}</p> : null}
          <AnswerText needsText={optionNeedsText(q.options.find((o) => o.id === opt)?.label)} disabled={!canWrite} />
          <div className="flex items-center gap-2"><button className="btn" disabled={!canWrite || decide.isPending}>Answer</button><MutationStatus error={decide.error} pending={decide.isPending} /></div>
        </form>
      )}
    </div>
  );
}

function ApprovalBody({ item, canApprove, principal }: { item: Extract<InboxItem, { kind: 'approval' }>; canApprove: boolean; principal: string | null }) {
  const p = item.package; const a = item.approval;
  const decide = useDecide();
  const [choice, setChoice] = useState<'approve' | 'reject'>('approve');
  const open = item.status === 'open';
  const isRequester = principal !== null && a.requestedBy.endsWith(principal);
  const alreadyApproved = principal !== null && item.approvalsSoFar.some((x) => x.endsWith(principal));
  const needed = item.requiresTwoPerson ? 2 : 1;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const rationale = String(f.get('rationale') ?? '').trim();
    const reasonCode = String(f.get('reasonCode') ?? '');
    const decision: DecideInput = { decision: choice, packageHash: p.packageHash, ...(rationale ? { rationale } : {}), ...(reasonCode ? { reasonCode: reasonCode as DecideInput['reasonCode'] } : {}) };
    decide.mutate({ id: item.inboxItemId, decision });
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{p.action}</span>
        <Level value={p.sideEffectClass} title="side-effect class" />
        {p.riskTier ? <Level value={p.riskTier} title="risk tier" /> : null}
        <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${item.requiresTwoPerson ? 'bg-purple-100 text-purple-900 ring-purple-600/30 dark:bg-purple-950 dark:text-purple-200' : 'bg-zinc-100 text-zinc-700 ring-zinc-400/30 dark:bg-zinc-800 dark:text-zinc-300'}`}>
          {item.requiresTwoPerson ? '2-person rule' : 'single approver'} · {item.approvalsSoFar.length}/{needed} approved
        </span>
        {item.approvalsSoFar.length ? <span className="muted text-xs">by {item.approvalsSoFar.join(', ')}</span> : null}
      </div>
      <p className="text-sm">{p.summary}</p>
      <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
        <dt className="muted">Requested by</dt><dd>{a.requestedBy} · <Time iso={a.requestedAt} /> · expires <Time iso={a.expiresAt} /></dd>
        <dt className="muted">Affected</dt><dd>{p.affectedComponents.length ? p.affectedComponents.join(', ') : '—'}{p.blastRadius ? ` · blast radius ${p.blastRadius}` : ''}</dd>
        <dt className="muted">Rollback plan</dt><dd>{p.rollbackPlan ?? <span className="text-amber-700 dark:text-amber-300">none provided</span>}</dd>
        <dt className="muted">Evidence</dt><dd className="flex flex-wrap gap-2">{p.evidenceIds.length ? p.evidenceIds.map((id) => <Link key={id} href={`/evidence/record/${encodeURIComponent(id)}`} className="mono">{id}</Link>) : <span className="text-amber-700 dark:text-amber-300">no evidence attached</span>}</dd>
        <dt className="muted">Package hash</dt><dd><Mono>{p.packageHash}</Mono></dd>
      </dl>
      {p.diff ? <details><summary className="cursor-pointer text-sm">Diff</summary><DataBlock value={p.diff} label="Diff reference" /></details> : null}
      {a.decision ? <p className="text-sm">Decision: <Badge value={a.decision} /> {a.approver ?? ''}{a.secondApprover ? ` + ${a.secondApprover}` : ''}{a.rationale ? ` — ${a.rationale}` : ''}</p> : null}
      {open ? (
        !canApprove ? <p className="muted text-sm">Approvals require the approver, lead or admin role.</p> :
        isRequester ? <p className="text-sm text-amber-800 dark:text-amber-300">You requested this action; another person must approve it.</p> :
        alreadyApproved ? <p className="text-sm">You already approved; awaiting a second, distinct approver.</p> : (
          <form onSubmit={submit} className="space-y-2">
            <fieldset className="flex gap-4"><legend className="sr-only">Decision</legend>
              <label className="flex items-center gap-1"><input type="radio" name={`d-${item.inboxItemId}`} checked={choice === 'approve'} onChange={() => setChoice('approve')} /> Approve</label>
              <label className="flex items-center gap-1"><input type="radio" name={`d-${item.inboxItemId}`} checked={choice === 'reject'} onChange={() => setChoice('reject')} /> Reject</label>
            </fieldset>
            <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
              <label className="flex flex-col gap-1">Rationale <input name="rationale" required={choice === 'reject'} /></label>
              <label className="flex flex-col gap-1">Reason code
                <select name="reasonCode" defaultValue="POLICY_REQUIRED">{INTERVENTION_REASONS.map((r) => <option key={r} value={r}>{humanize(r)}</option>)}</select>
              </label>
            </div>
            <div className="flex items-center gap-2">
              <button className={choice === 'approve' ? 'btn' : 'btn-danger'} disabled={decide.isPending}>{choice === 'approve' ? 'Approve' : 'Reject'} package {p.packageHash.slice(0, 8)}</button>
              <MutationStatus error={decide.error} pending={decide.isPending} success={decide.data ? (decide.data.awaitingSecondApprover ? 'Recorded — awaiting a second approver.' : `Decided (${decide.data.status}).`) : null} />
            </div>
          </form>
        )
      ) : null}
    </div>
  );
}

function EscalationBody({ item, canWrite }: { item: Extract<InboxItem, { kind: 'escalation' }>; canWrite: boolean }) {
  const e = item.escalation;
  const [opt, setOpt] = useState(e.recommendedOptionId ?? '');
  const decide = useDecide();
  function submit(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    const f = new FormData(ev.currentTarget);
    const answer = String(f.get('answer') ?? '').trim(); const rationale = String(f.get('rationale') ?? '').trim();
    decide.mutate({ id: item.inboxItemId, decision: { decision: 'resolve', ...(opt ? { optionId: opt } : {}), ...(answer ? { answer } : {}), ...(rationale ? { rationale } : {}) } });
  }
  return (
    <div className="space-y-2">
      <p className="text-sm"><Badge value={e.source} tone="bad" /> {e.reason}</p>
      {e.attributionId ? <p className="muted text-xs">Failure attribution <span className="mono">{e.attributionId}</span></p> : null}
      {e.diagnosis ? <details><summary className="cursor-pointer text-sm">Diagnosis</summary><DataBlock value={e.diagnosis} label="Diagnosis" /></details> : null}
      {item.status === 'open' ? (
        <form onSubmit={submit} className="space-y-2">
          <Options name={`e-${item.inboxItemId}`} options={e.options} recommended={e.recommendedOptionId} value={opt} onChange={setOpt} disabled={!canWrite} />
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1">Instruction (optional) <input name="answer" disabled={!canWrite} /></label>
            <label className="flex flex-col gap-1">Rationale <input name="rationale" disabled={!canWrite} /></label>
          </div>
          <div className="flex items-center gap-2"><button className="btn" disabled={!canWrite || decide.isPending}>Resolve</button><MutationStatus error={decide.error} pending={decide.isPending} /></div>
        </form>
      ) : null}
    </div>
  );
}
