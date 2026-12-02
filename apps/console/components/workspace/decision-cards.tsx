'use client';
/**
 * In-chat decision cards. Blockers are resolved where the conversation happens:
 *  - DecisionCard: an Inbox approval (spec / plan / release …) shown with its full package, or an escalation with its
 *    options. The USER decides by clicking (the assistant never decides); the platform enforces who may approve.
 *  - AskCardView: questions the assistant asked; answered in place.
 * After the last open card of an assistant message is settled, the workspace resumes the agent automatically.
 */
import { Check, CircleDashed, HelpCircle, Loader2, RotateCcw } from 'lucide-react';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { ApprovalDetails } from '@/components/work/approval-details';
import { Badge } from '@/components/ui';
import { requesterMayApprove } from '@/lib/approval-rules';
import { proposalRecovery } from '@/lib/chat-recovery';
import type { AskCard, DecisionInput, Proposal } from './types';

/** Left rule of an in-chat card by state: amber while it waits on you, then green / red / grey once settled. */
export const cardRail = (state: Proposal['state'] | 'answered'): string =>
  state === 'pending' ? 'border-l-amber-500 dark:border-l-amber-400'
    : state === 'running' ? 'border-l-brand-500 dark:border-l-brand-400'
      : state === 'done' || state === 'answered' ? 'border-l-emerald-500 dark:border-l-emerald-400'
        : state === 'failed' ? 'border-l-red-500 dark:border-l-red-400'
          : 'border-l-zinc-300 dark:border-l-zinc-600';

const stateBadge = (p: Proposal) => (p.state === 'pending' ? 'awaiting_approval' : p.state === 'done' ? 'completed' : p.state === 'running' ? 'running' : p.state);

/**
 * What a failed card offers (lib/chat-recovery): Retry the same decision, Reload an out-of-date page, or Ask again for
 * a fresh proposal when the old one expired. Shown under the failure message of both proposal card kinds.
 */
export function ProposalRecoveryActions({ p, onRetry, onAskAgain }: { p: Proposal; onRetry?: (() => void) | undefined; onAskAgain?: (() => void) | undefined }) {
  const r = proposalRecovery(p);
  if (!r) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {r === 'retry' && onRetry ? <button type="button" className="btn-secondary !py-1 text-xs" onClick={onRetry}><RotateCcw className="size-3.5" aria-hidden />Retry{p.attempts && p.attempts > 1 ? ` (tried ${p.attempts} times)` : ''}</button> : null}
      {r === 'reload' ? <button type="button" className="btn-secondary !py-1 text-xs" onClick={() => window.location.reload()}><RotateCcw className="size-3.5" aria-hidden />Reload the page</button> : null}
      {r === 'ask_again' && onAskAgain ? <button type="button" className="btn-secondary !py-1 text-xs" onClick={onAskAgain}>Ask for a new proposal</button> : null}
      {r === 'retry' && p.action.kind === 'create_work_item' ? <span className="muted text-xs">Retrying never creates a duplicate.</span> : null}
    </div>
  );
}

export function DecisionCard({ p, onDecide, onRetry, onAskAgain }: { p: Proposal; onDecide: (ok: boolean, extra?: DecisionInput) => void; onRetry?: () => void; onAskAgain?: () => void }) {
  const [reason, setReason] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const a = p.action;
  const pending = p.state === 'pending';
  return (
    <div className={`space-y-2.5 rounded-xl border border-l-[3px] border-line bg-canvas p-3.5 text-sm shadow-[0_1px_2px_rgb(31_30_29/0.05)] dark:border-line-dark dark:bg-canvas-dark ${cardRail(p.state)}`}>
      <div className="flex items-center gap-2">
        <CircleDashed className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
        <p className="min-w-0 flex-1 font-semibold">{a.kind === 'decide_approval' ? `Your decision: ${a.input.action.startsWith('spec:') ? 'approve the spec' : a.input.action.startsWith('plan:') ? 'approve the plan' : a.input.action}` : 'Your decision: escalation'}</p>
        <Badge value={stateBadge(p)} />
      </div>
      {p.rationale ? <p className="muted text-xs">{p.rationale}</p> : null}

      {a.kind === 'decide_approval' ? (
        <>
          <p className="text-xs">{a.input.summary}{a.input.tier ? ` · ${a.input.tier}` : ''} · requested by {a.input.requestedBy}</p>
          <ApprovalDetails details={a.input.details} />
          {!requesterMayApprove(a.input.action, a.input.tier) && /^(spec|plan):/.test(a.input.action)
            ? <p className="text-xs text-amber-800 dark:text-amber-300">{a.input.tier} is high risk: if you submitted this work item, a colleague must approve it (segregation of duties).</p> : null}
          {pending ? (
            rejecting ? (
              <form className="flex flex-wrap items-end gap-2" onSubmit={(e: FormEvent) => { e.preventDefault(); if (reason.trim()) onDecide(true, { rationale: reason.trim(), reject: true }); }}>
                <span className="sr-only">Rejecting is a decision on the platform; use Not now to only skip.</span>
                <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs">What should change?
                  <input required value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. AC-3 must be measurable" />
                </label>
                <button className="btn-danger" disabled={!reason.trim()}>Reject with reason</button>
                <button type="button" className="btn-ghost" onClick={() => setRejecting(false)}>Back</button>
              </form>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn" onClick={() => onDecide(true)}><Check className="size-3.5" aria-hidden />Approve</button>
                <button type="button" className="btn-secondary" onClick={() => setRejecting(true)}>Request changes…</button>
                <button type="button" className="btn-ghost" onClick={() => onDecide(false)}>Not now</button>
              </div>
            )
          ) : null}
        </>
      ) : a.kind === 'resolve_escalation' ? (
        <>
          <p className="text-xs">{a.input.reason}</p>
          {pending ? (
            <div className="flex flex-wrap gap-2">
              {a.input.options.map((o) => (
                <button key={o.id} type="button" className={o.id === a.input.recommended ? 'btn' : 'btn-secondary'} onClick={() => onDecide(true, { optionId: o.id })}>
                  {o.label}{o.id === a.input.recommended ? ' (recommended)' : ''}
                </button>
              ))}
              <button type="button" className="btn-ghost" onClick={() => onDecide(false)}>Not now</button>
            </div>
          ) : null}
        </>
      ) : null}
      {p.state === 'running' ? <p className="muted flex items-center gap-1 text-xs"><Loader2 className="size-3.5 animate-spin" aria-hidden />Recording your decision…</p> : null}
      {p.result ? <p className={`text-xs ${p.state === 'failed' ? 'text-red-700 dark:text-red-300' : ''}`}>{p.result}{p.href ? <> <Link href={p.href}>Open</Link></> : null}</p> : null}
      <ProposalRecoveryActions p={p} onRetry={onRetry} onAskAgain={onAskAgain} />
    </div>
  );
}

export function AskCardView({ ask, onAnswer }: { ask: AskCard; onAnswer: (answers: Record<string, string>) => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [other, setOther] = useState<Record<string, boolean>>({});
  const answered = ask.state === 'answered';
  const set = (id: string, v: string) => setValues((cur) => ({ ...cur, [id]: v }));
  const complete = ask.questions.every((q) => (values[q.id] ?? '').trim());
  return (
    <form className={`space-y-3 rounded-xl border border-l-[3px] border-line bg-canvas p-3.5 text-sm shadow-[0_1px_2px_rgb(31_30_29/0.05)] dark:border-line-dark dark:bg-canvas-dark ${cardRail(ask.state === 'answered' ? 'answered' : 'pending')}`}
      onSubmit={(e) => { e.preventDefault(); if (complete) onAnswer(values); }} aria-label="Questions from the assistant">
      <p className="flex items-center gap-2 font-semibold"><HelpCircle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />{answered ? 'You answered' : 'The assistant needs your input'}</p>
      {ask.context ? <p className="text-[13px] leading-5 text-zinc-600 dark:text-zinc-300">{ask.context}</p> : null}
      <ol className="space-y-3">
        {ask.questions.map((q, i) => (
          <li key={q.id} className="space-y-1">
            <p className="font-medium">{i + 1}. {q.text}</p>
            {q.why ? <p className="muted text-xs">{q.why}</p> : null}
            {answered ? <p className="text-xs">→ {ask.answers?.[q.id] ?? '(no answer)'}</p> : q.options?.length ? (
              <div className="flex flex-col gap-0.5 text-xs">
                {q.options.map((o) => (
                  <label key={o} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-zinc-50 dark:hover:bg-white/[0.03]">
                    <input type="radio" name={`${ask.id}-${q.id}`} checked={!other[q.id] && values[q.id] === o} onChange={() => { setOther((c) => ({ ...c, [q.id]: false })); set(q.id, o); }} />{o}
                  </label>
                ))}
                {q.allowOther !== false ? (
                  <label className="flex items-center gap-2 rounded-md px-2 py-1.5">
                    <input type="radio" name={`${ask.id}-${q.id}`} checked={!!other[q.id]} onChange={() => { setOther((c) => ({ ...c, [q.id]: true })); set(q.id, ''); }} />Other:
                    <input className="min-w-0 flex-1" disabled={!other[q.id]} value={other[q.id] ? values[q.id] ?? '' : ''} onChange={(e) => set(q.id, e.target.value)} />
                  </label>
                ) : null}
              </div>
            ) : (
              <textarea rows={2} className="w-full text-sm" value={values[q.id] ?? ''} onChange={(e) => set(q.id, e.target.value)} placeholder="Your answer" />
            )}
          </li>
        ))}
      </ol>
      {!answered ? <button className="btn" disabled={!complete}>Send answers and continue</button> : null}
    </form>
  );
}
