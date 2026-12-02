'use client';
/**
 * Inbox triage: the queue of decisions agents are waiting on (left) and the selected item with its decision (right).
 * Queue order: escalated, then by deadline (overdue first). The selection is mirrored into the URL (`?item=`), so a
 * link to one inbox item opens it directly. Decision payloads, package-hash binding, segregation of duties and the
 * two-person rule are unchanged; the platform enforces all of them again.
 */
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState, type FormEvent, type ReactNode } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { DataBlock, ErrorPanel, Skeleton, Time } from '@/components/ui';
import { AnswerText } from '@/components/work/answer-text';
import { ApprovalDetails } from '@/components/work/approval-details';
import { AI_AUTHORED_ACTION, requesterMayApprove } from '@/lib/approval-rules';
import { describeError } from '@/lib/errors';
import { INTERVENTION_REASONS, formatDateTime, humanize, slaState } from '@/lib/format';
import { KIND_LABEL, STATUS_LABEL, orderInbox, pickSelected, type InboxKind, type InboxStatus } from '@/lib/inbox';
import { trpc } from '@/lib/trpc/react';
import type { DecideInput, InboxItem } from '@/lib/trpc/types';
import { optionNeedsText } from '@/lib/work';

const SLA_TEXT = { bad: 'text-red-700 dark:text-red-400', warn: 'text-amber-700 dark:text-amber-400', muted: 'text-zinc-500 dark:text-zinc-400' } as const;
const KIND_DOT: Record<InboxKind, string> = { question: 'bg-brand-600 dark:bg-brand-400', approval: 'bg-amber-500 dark:bg-amber-400', escalation: 'bg-red-600 dark:bg-red-400' };

export function InboxList({ kind, status, canWrite, canApprove, principal }: { kind: InboxKind | undefined; status: InboxStatus; canWrite: boolean; canApprove: boolean; principal: string | null }) {
  const router = useRouter();
  const path = usePathname();
  const sp = useSearchParams();
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const q = trpc.inbox.list.useQuery({ ...(kind ? { kind } : {}), status, limit: 25, ...(cursor ? { cursor } : {}) }, { refetchInterval: 10_000 });
  const select = (id: string) => {
    const next = new URLSearchParams(sp.toString());
    next.set('item', id);
    router.replace(`${path}?${next}`, { scroll: false });
  };

  if (q.isLoading) return <Skeleton lines={6} />;
  if (q.error) return <ErrorPanel error={describeError(q.error)} context="inbox.list" />;
  const items = orderInbox(q.data?.items ?? []);
  const selected = pickSelected(items, sp.get('item'));
  if (!items.length) {
    return (
      <div className="rounded-xl border border-dashed border-zinc-300 bg-canvas px-6 py-14 text-center dark:border-line-dark dark:bg-canvas-dark">
        <p className="text-[15px] font-medium">{status === 'open' ? 'Nothing is waiting on you' : `No ${STATUS_LABEL[status].toLowerCase()} items`}</p>
        {status === 'open' ? <p className="muted mx-auto mt-1 max-w-md text-sm">When an agent needs an answer, an approval or help after a failure, it shows up here.</p> : null}
      </div>
    );
  }

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[22rem_minmax(0,1fr)] lg:gap-6">
      <nav aria-label="Inbox items" className="panel min-w-0 p-1.5 lg:sticky lg:top-8 lg:max-h-[calc(100dvh-4rem)] lg:overflow-y-auto">
        <ul className="space-y-px">
          {items.map((i) => {
            const on = selected?.inboxItemId === i.inboxItemId;
            const sla = i.status === 'open' ? slaState(i.slaDueAt) : null;
            return (
              <li key={i.inboxItemId}>
                <button type="button" onClick={() => select(i.inboxItemId)} aria-current={on ? 'true' : undefined}
                  className={`relative w-full rounded-lg px-3 py-2.5 text-left transition-colors ${on ? 'bg-brand-50/70 before:absolute before:top-2 before:bottom-2 before:left-0 before:w-[3px] before:rounded-r-full before:bg-brand-600 dark:bg-brand-950/40 dark:before:bg-brand-400' : 'hover:bg-zinc-50 dark:hover:bg-white/[0.03]'}`}>
                  <span className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                    <span aria-hidden className={`size-2 rounded-full ${KIND_DOT[i.kind as InboxKind] ?? 'bg-zinc-400'}`} />
                    {KIND_LABEL[i.kind as InboxKind] ?? humanize(i.kind)}
                    {i.escalationLevel > 0 ? <span className="font-medium text-red-700 dark:text-red-400">escalated {i.escalationLevel > 1 ? `×${i.escalationLevel}` : ''}</span> : null}
                    <span className={`ml-auto tabular-nums ${sla ? SLA_TEXT[sla.tone] : ''}`}>{sla ? sla.label : STATUS_LABEL[i.status as InboxStatus] ?? i.status}</span>
                  </span>
                  <span className={`mt-1 line-clamp-2 block text-sm leading-5 ${on ? 'font-medium text-ink dark:text-white' : ''}`}>{i.title}</span>
                </button>
              </li>
            );
          })}
        </ul>
        <div className="flex gap-2 px-3 text-sm empty:hidden [&:has(button)]:mt-2 [&:has(button)]:border-t [&:has(button)]:border-line [&:has(button)]:pt-2 dark:[&:has(button)]:border-line-dark">
          {cursor ? <button type="button" className="text-brand-700 hover:underline dark:text-brand-400" onClick={() => setCursor(undefined)}>First page</button> : null}
          {q.data?.nextCursor ? <button type="button" className="text-brand-700 hover:underline dark:text-brand-400" onClick={() => setCursor(q.data!.nextCursor ?? undefined)}>More items</button> : null}
        </div>
      </nav>

      {selected ? (
        <article aria-labelledby="inbox-item-title" className="panel min-w-0 p-5 sm:p-6" key={selected.inboxItemId}>
          <ItemHeader item={selected} />
          {selected.kind === 'question' ? <QuestionBody item={selected} canWrite={canWrite} />
            : selected.kind === 'approval' ? <ApprovalBody item={selected} canApprove={canApprove} principal={principal} />
              : <EscalationBody item={selected} canWrite={canWrite} />}
        </article>
      ) : null}
    </div>
  );
}

function ItemHeader({ item }: { item: InboxItem }) {
  const sla = item.status === 'open' ? slaState(item.slaDueAt) : null;
  return (
    <header className="mb-6 border-b border-line pb-5 dark:border-line-dark">
      <p className="flex flex-wrap items-center gap-x-1 text-sm text-zinc-500 dark:text-zinc-400">
        <span aria-hidden className={`mr-1 size-2 rounded-full ${KIND_DOT[item.kind as InboxKind] ?? 'bg-zinc-400'}`} />
        {KIND_LABEL[item.kind as InboxKind] ?? humanize(item.kind)}
        {item.workItemId ? <> for <Link href={`/work/${encodeURIComponent(item.workItemId)}`}>the work item</Link></> : null}
        {item.taskId && !item.taskId.startsWith('wi:') ? <>, <Link href={`/tasks/${encodeURIComponent(item.taskId)}`}>task</Link></> : null}
      </p>
      <h2 id="inbox-item-title" className="mt-1.5 text-[20px] leading-7 text-balance">{item.title}</h2>
      <p className="mt-2 text-sm">
        {sla ? <span className={`font-medium ${SLA_TEXT[sla.tone]}`} title={`Deadline ${formatDateTime(item.slaDueAt)}`}>{sla.label}</span> : <span className="muted">{STATUS_LABEL[item.status as InboxStatus] ?? item.status}</span>}
        <span className="muted">. Raised <Time iso={item.createdAt} />.</span>
        {item.escalationLevel > 0 ? <span className="text-red-700 dark:text-red-400"> Escalated {item.escalationLevel} time{item.escalationLevel === 1 ? '' : 's'} because nobody decided in time.</span> : null}
      </p>
    </header>
  );
}

function useDecide() {
  const utils = trpc.useUtils();
  return trpc.inbox.decide.useMutation({ onSuccess: () => utils.inbox.list.invalidate() });
}

/** Choices as a list of selectable rows (radio inputs underneath, so keyboard and forms work as usual). */
function Options({ name, options, recommended, rationale, value, onChange, disabled }: {
  name: string; options: { id: string; label: string; description?: string | undefined }[]; recommended: string | null; rationale?: string | null;
  value: string; onChange: (v: string) => void; disabled: boolean;
}) {
  if (!options.length) return null;
  return (
    <fieldset>
      <legend className="mb-2 text-sm font-medium">Choose an option</legend>
      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line dark:divide-line-dark dark:border-line-dark">
        {options.map((o) => (
          <label key={o.id} className={`flex cursor-pointer items-start gap-3 px-4 py-3 text-sm transition-colors has-[:disabled]:cursor-not-allowed ${value === o.id ? 'bg-brand-50/60 shadow-[inset_3px_0_0_var(--color-brand-600)] dark:bg-brand-950/30' : 'hover:bg-zinc-50 dark:hover:bg-white/[0.03]'}`}>
            <input type="radio" name={name} value={o.id} checked={value === o.id} onChange={() => onChange(o.id)} disabled={disabled} className="mt-1" />
            <span className="min-w-0">
              <span className="font-medium">{o.label}</span>
              {o.id === recommended ? <span className="ml-2 rounded bg-brand-100 px-1.5 py-px text-[11px] font-medium text-brand-800 dark:bg-brand-950 dark:text-brand-300">Recommended</span> : null}
              {o.description ? <span className="muted mt-0.5 block text-[13px]">{o.description}</span> : null}
              {o.id === recommended && rationale ? <span className="mt-1 block text-[13px] text-zinc-600 dark:text-zinc-400">Why: {rationale}</span> : null}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function Closed({ children }: { children: ReactNode }) {
  return <div className="rounded-r-lg border-l-[3px] border-zinc-300 bg-zinc-50 py-2.5 pr-3 pl-4 text-sm dark:border-zinc-600 dark:bg-white/[0.02]">{children}</div>;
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
    <div className="max-w-2xl space-y-5">
      <p className="text-[17px] leading-8">{q.text}</p>
      {q.context ? <p className="text-sm leading-6 text-zinc-600 dark:text-zinc-300"><span className="font-medium">Why we ask: </span>{q.context}</p> : null}
      {q.blocking ? <p className="text-sm text-amber-700 dark:text-amber-400">The agents cannot finish the specification until this is answered.</p> : null}
      {!open ? <Closed><p className="muted">Answer</p><p className="mt-0.5">{q.answer ?? 'No answer recorded.'}</p></Closed> : (
        <form onSubmit={submit} className="space-y-4">
          <Options name={`q-${item.inboxItemId}`} options={q.options} recommended={q.recommendedOptionId} rationale={q.recommendationRationale} value={opt} onChange={setOpt} disabled={!canWrite} />
          <AnswerText needsText={optionNeedsText(q.options.find((o) => o.id === opt)?.label)} disabled={!canWrite} />
          <div className="flex flex-wrap items-center gap-3">
            <button className="btn" disabled={!canWrite || decide.isPending}>Send answer</button>
            {!canWrite ? <span className="muted text-sm">Answering needs the member role or higher.</span> : null}
            <MutationStatus error={decide.error} pending={decide.isPending} success={decide.isSuccess ? 'Answer sent. The agents continue.' : null} />
          </div>
        </form>
      )}
    </div>
  );
}

function ApprovalBody({ item, canApprove, principal }: { item: Extract<InboxItem, { kind: 'approval' }>; canApprove: boolean; principal: string | null }) {
  const p = item.package; const a = item.approval;
  const decide = useDecide();
  const [missingReason, setMissingReason] = useState<'approve' | 'reject' | null>(null);
  const open = item.status === 'open';
  // the submitter may approve the AI's spec / plan draft below T3 (platform rule); otherwise another person must
  const ownsIt = principal !== null && a.requestedBy.endsWith(principal);
  const isRequester = ownsIt && !requesterMayApprove(a.action, p.riskTier);
  // SDLC stage gate (wil-stage-gates): the requester reviews every stage of their work item, no approver role needed
  const stageGate = AI_AUTHORED_ACTION.test(a.action);
  const stage = typeof p.details?.stage === 'number' ? { n: p.details.stage as number, title: String(p.details.stage_title ?? '') } : null;
  const alreadyApproved = principal !== null && item.approvalsSoFar.some((x) => x.endsWith(principal));
  const needed = item.requiresTwoPerson ? 2 : 1;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const choice = ((e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null)?.value === 'reject' ? 'reject' : 'approve';
    const f = new FormData(e.currentTarget);
    const rationale = String(f.get('rationale') ?? '').trim();
    const reasonCode = String(f.get('reasonCode') ?? '');
    // the platform records a rationale with every approval decision (audit trail), so both buttons need one
    if (!rationale) { setMissingReason(choice); return; }
    setMissingReason(null);
    const decision: DecideInput = { decision: choice, packageHash: p.packageHash, ...(rationale ? { rationale } : {}), ...(reasonCode ? { reasonCode: reasonCode as DecideInput['reasonCode'] } : {}) };
    decide.mutate({ id: item.inboxItemId, decision });
  }
  const warn = (t: string) => <span className="text-amber-700 dark:text-amber-400">{t}</span>;
  return (
    <div className="max-w-2xl space-y-6">
      <div className="space-y-2">
        {stage ? <p className="eyebrow">Stage {stage.n} of 7{stage.title ? ` · ${stage.title}` : ''}</p> : null}
        <p className="text-[17px] leading-8">{p.summary}</p>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Action <span className="font-mono text-[13px]">{p.action}</span>
          {p.riskTier ? <>, risk {p.riskTier}</> : null}, side-effect class {p.sideEffectClass}.
        </p>
      </div>

      <ApprovalDetails details={p.details} />

      <dl className="grid gap-x-6 gap-y-2.5 text-sm sm:grid-cols-[8.5rem_minmax(0,1fr)]">
        <dt className="muted">Requested by</dt><dd>{a.requestedBy}, <Time iso={a.requestedAt} /></dd>
        <dt className="muted">Expires</dt><dd><Time iso={a.expiresAt} /></dd>
        <dt className="muted">Affects</dt><dd>{p.affectedComponents.length ? p.affectedComponents.join(', ') : <span className="muted">not stated</span>}{p.blastRadius ? `; blast radius ${p.blastRadius}` : ''}
          {p.impactBasis ? <span className="muted text-xs"> ({p.impactBasis === 'graph' ? 'from the knowledge graph' : 'risk-tier estimate, the knowledge graph has no data for this change'})</span> : null}
          {p.affectedServices?.length ? <div className="text-xs">Services: <span className="font-mono">{p.affectedServices.join(', ')}</span></div> : null}
          {p.affectedWorkItems?.length ? <div className="text-xs">Work items: {p.affectedWorkItems.map((w, n) => <span key={w}>{n ? ', ' : ''}<Link href={`/work/${encodeURIComponent(w)}`} className="font-mono">{w}</Link></span>)}</div> : null}
          {p.affectedTests?.length ? <div className="text-xs">Tests: <span className="font-mono">{p.affectedTests.join(', ')}</span></div> : null}
        </dd>
        <dt className="muted">If it goes wrong</dt><dd>{p.rollbackPlan ?? warn('No rollback plan was provided.')}</dd>
        <dt className="muted">Evidence</dt>
        <dd className="flex flex-wrap gap-x-3 gap-y-1">{p.evidenceIds.length ? p.evidenceIds.map((id) => <Link key={id} href={`/evidence/record/${encodeURIComponent(id)}`} className="font-mono text-xs">{id}</Link>) : warn('No evidence attached.')}</dd>
        <dt className="muted">Approvers</dt>
        <dd>{item.requiresTwoPerson ? 'Two different people must approve' : 'One approval is enough'}: {item.approvalsSoFar.length} of {needed} so far{item.approvalsSoFar.length ? ` (${item.approvalsSoFar.join(', ')})` : ''}.</dd>
      </dl>
      {p.diff ? <details><summary className="cursor-pointer text-sm text-brand-700 dark:text-brand-400">Show the change</summary><div className="mt-2"><DataBlock value={p.diff} label="Diff reference" /></div></details> : null}

      {a.decision ? (
        <Closed>
          <p><span className="font-medium">{a.decision === 'approved' ? 'Approved' : a.decision === 'rejected' ? 'Changes requested' : 'Expired without a decision'}</span>
            {a.approver ? ` by ${a.approver}` : ''}{a.secondApprover ? ` and ${a.secondApprover}` : ''}.</p>
          {a.rationale ? <p className="muted mt-0.5">{a.rationale}</p> : null}
        </Closed>
      ) : null}

      {open ? (
        !canApprove && !(ownsIt && stageGate) ? <Closed><p className="muted">{stageGate ? 'This stage is reviewed by the person who requested the work item.' : 'Approving needs the approver, lead or admin role.'}</p></Closed>
          : isRequester ? (
            <Closed><p className="text-amber-800 dark:text-amber-300">{AI_AUTHORED_ACTION.test(a.action)
              ? `This ${p.riskTier ?? ''} work is high risk, so someone other than its submitter (${a.requestedBy}) must approve it.`
              : `You requested this action, so another person with the approver, lead or admin role must approve it.`} The work item waits here until then.</p></Closed>
          ) : alreadyApproved ? <Closed><p>You approved this. It now needs a second, different approver.</p></Closed> : (
            <form onSubmit={submit} className="space-y-3 border-t border-line pt-5 dark:border-line-dark">
              <label className="flex flex-col gap-1 text-sm">Reason <span className="muted text-xs">Required. Kept in the audit trail.</span>
                <textarea name="rationale" rows={2} maxLength={2000} onChange={() => setMissingReason(null)} aria-invalid={missingReason !== null} aria-describedby={missingReason ? 'approval-reason-error' : undefined}
                  placeholder={stageGate ? 'Approve: what you checked. Request changes: what should change. The agents revise this stage and ask you again.' : 'e.g. Checked the plan and rollback, looks safe to ship.'} />
              </label>
              {missingReason ? <p id="approval-reason-error" className="text-sm text-red-700 dark:text-red-400" role="alert">{missingReason === 'approve' ? 'Add a short reason for approving.' : 'Say what needs to change.'}</p> : null}
              <details className="text-sm">
                <summary className="muted cursor-pointer select-none">Reason category</summary>
                <select name="reasonCode" defaultValue="POLICY_REQUIRED" className="mt-2">{INTERVENTION_REASONS.map((r) => <option key={r} value={r}>{humanize(r)}</option>)}</select>
              </details>
              <div className="flex flex-wrap items-center gap-2">
                <button className="btn" name="choice" value="approve" disabled={decide.isPending}>Approve</button>
                <button className="btn-secondary" name="choice" value="reject" disabled={decide.isPending}>Request changes</button>
                <span className="muted text-xs" title={p.packageHash}>Applies to package {p.packageHash.slice(0, 8)}: if it changes, you will be asked again.</span>
              </div>
              <MutationStatus error={decide.error} pending={decide.isPending} success={decide.data ? (decide.data.awaitingSecondApprover ? 'Recorded. Waiting for a second approver.' : `Decided (${humanize(decide.data.status).toLowerCase()}).`) : null} />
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
    <div className="max-w-2xl space-y-5">
      <p className="text-[17px] leading-8">{e.reason}</p>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        Raised by {humanize(e.source).toLowerCase()}.{e.attributionId ? <> Failure analysis <span className="font-mono text-xs">{e.attributionId}</span>.</> : null}
      </p>
      {e.diagnosis ? <details><summary className="cursor-pointer text-sm text-brand-700 dark:text-brand-400">Show the diagnosis</summary><div className="mt-2"><DataBlock value={e.diagnosis} label="Diagnosis" /></div></details> : null}
      {item.status === 'open' ? (
        <form onSubmit={submit} className="space-y-4">
          <Options name={`e-${item.inboxItemId}`} options={e.options} recommended={e.recommendedOptionId} value={opt} onChange={setOpt} disabled={!canWrite} />
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-sm">Instruction for the agent <span className="muted text-xs">(optional)</span><textarea name="answer" rows={2} disabled={!canWrite} /></label>
            <label className="flex flex-col gap-1 text-sm">Why <span className="muted text-xs">(kept in the audit trail)</span><textarea name="rationale" rows={2} disabled={!canWrite} /></label>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button className="btn" disabled={!canWrite || decide.isPending}>Resolve</button>
            {!canWrite ? <span className="muted text-sm">Resolving needs the member role or higher.</span> : null}
            <MutationStatus error={decide.error} pending={decide.isPending} success={decide.isSuccess ? 'Resolved. The agents continue.' : null} />
          </div>
        </form>
      ) : <Closed><p className="muted">{STATUS_LABEL[item.status as InboxStatus] ?? item.status}.</p></Closed>}
    </div>
  );
}
