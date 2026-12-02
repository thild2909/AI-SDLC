/**
 * Activity feed of a work item (issue-tracker style): status changes as compact lines ("X moved it from A to B,
 * ↳ handed to <agent>"), and what the agents produced as cards anchored where it happened in the lifecycle:
 * the clarification questions (at Clarifying), the build plan (at Planned / In progress), the result (at Verifying).
 * The last line says who holds the item now. Server component (renders the interactive QuestionCard when allowed).
 */
import { Check, CornerDownRight, GitPullRequestArrow } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { AnsweredQuestion, QuestionCard, type QuestionLike } from '@/components/work/question-card';
import { ROLE_LABELS } from '@/lib/agents';
import { formatDateTime, formatRelative } from '@/lib/format';
import type { TransitionLike } from '@/lib/timeline';
import { STAGE_LABEL, actorLabel, stageOwner, type StageOwner } from '@/lib/work';
import { AgentAvatar, HolderBadge } from './agent';
import { StatusIcon } from './icons';

export interface FeedTask { taskId: string; title: string; status: string; role: string | null }
export interface FeedResult { title: string; href: string; additions: number; deletions: number; files: number; pr: { number: number; url: string } | null; updatedAt: string }

const stage = (s: string | null) => (s ? (STAGE_LABEL as Record<string, string>)[s] ?? s.replace(/_/g, ' ') : '');
const ROLES = ROLE_LABELS as Record<string, string>;

function When({ iso }: { iso: string }) {
  return <time dateTime={iso} title={formatDateTime(iso)} className="ml-auto shrink-0 pl-3 text-caption whitespace-nowrap text-zinc-500 tabular-nums dark:text-zinc-400">{formatRelative(iso)}</time>;
}

function Handoff({ owner }: { owner: StageOwner }) {
  if (owner.kind === 'none') return null;
  return (
    <p className="mt-0.5 flex items-center gap-1.5 pl-6 text-label text-zinc-500 dark:text-zinc-400">
      <CornerDownRight className="size-3.5 shrink-0 text-faint dark:text-faint-dark" aria-hidden />
      {owner.kind === 'agent' ? <>Handed to <AgentAvatar role={owner.role} size="xs" /><span className="font-medium text-zinc-700 dark:text-zinc-200">{owner.label}</span></> : <>Waiting on <span className="font-medium text-orange-700 dark:text-orange-300">{owner.label === 'You' ? 'an answer from you' : 'an approver'}</span></>}
    </p>
  );
}

function ActorName({ actor }: { actor: string }) {
  const a = actorLabel(actor, ROLES);
  return <span className="font-medium text-zinc-800 dark:text-zinc-100">{a.label}</span>;
}

/** Card posted "by" an agent: avatar + name + time, then the body. */
function AgentCard({ role, name, person = false, at, lead, children }: { role?: string; name: string; person?: boolean; at?: string | null; lead?: ReactNode; children?: ReactNode }) {
  return (
    <article className="rounded-xl border border-line bg-canvas px-4 py-3 shadow-card dark:border-line-dark dark:bg-canvas-dark">
      <header className="flex items-center gap-2.5">
        <AgentAvatar role={role} person={person} size="md" />
        <span className="text-body font-medium">{name}</span>
        {at ? <span className="text-label text-zinc-500 dark:text-zinc-400" title={formatDateTime(at)}>{formatRelative(at)}</span> : null}
      </header>
      {lead ? <div className="mt-2 text-body">{lead}</div> : null}
      {children ? <div className="mt-2.5">{children}</div> : null}
    </article>
  );
}

export function ActivityFeed({ transitions, current, questions, canAnswer, tasks, tasksHref, planApproved, result, interactive = true }: {
  transitions: readonly TransitionLike[]; current: string; questions: QuestionLike[]; canAnswer: boolean;
  tasks: FeedTask[]; tasksHref: string; planApproved: { by: string; at: string } | null | undefined; result: FeedResult | null; interactive?: boolean;
}) {
  const ts = [...transitions].sort((a, b) => a.at.localeCompare(b.at));
  const firstTo = (...s: string[]) => ts.findIndex((t) => s.includes(t.to));
  // where each card goes: after the transition that opened its stage (else at the end)
  const anchors = new Map<number, ReactNode[]>();
  const tail: ReactNode[] = [];
  const place = (i: number, node: ReactNode) => { if (i < 0) tail.push(node); else anchors.set(i, [...(anchors.get(i) ?? []), node]); };

  if (questions.length) {
    const open = questions.filter((q) => q.status === 'open');
    const closed = questions.filter((q) => q.status !== 'open');
    place(firstTo('clarifying'), (
      <AgentCard key="questions" role="ba" name={ROLES.ba ?? 'Business Analyst Agent'}
        lead={open.length ? `I need ${open.length === 1 ? 'an answer' : `${open.length} answers`} before I can write the spec.` : `Asked ${questions.length} question${questions.length === 1 ? '' : 's'} to pin down the request.`}>
        <div id="questions" className="scroll-mt-6 space-y-3">
          {open.map((q) => interactive ? <QuestionCard key={q.questionId} q={q} canAnswer={canAnswer} /> : <p key={q.questionId} className="rounded-lg border border-orange-200 bg-orange-50/60 px-3 py-2 text-body dark:border-orange-900/60 dark:bg-orange-950/30">{q.text}</p>)}
          {closed.length ? (
            <div className="divide-y divide-line rounded-lg border border-line px-3 dark:divide-line-dark dark:border-line-dark">
              {closed.map((q) => <AnsweredQuestion key={q.questionId} q={q} />)}
            </div>
          ) : null}
        </div>
      </AgentCard>
    ));
  }

  if (tasks.length) {
    const done = tasks.filter((t) => t.status === 'completed').length;
    const shown = tasks.slice(0, 8);
    place(firstTo('planned', 'in_progress'), (
      <AgentCard key="plan" role="planner" name={ROLES.planner ?? 'Planner Agent'} at={planApproved?.at ?? null} lead="Here is the plan.">
        <div className="rounded-lg border border-line px-3 py-2.5 dark:border-line-dark">
          <div className="mb-1.5 flex items-center justify-between text-label">
            <span className="font-medium">Build plan</span>
            <span className="text-zinc-500 tabular-nums dark:text-zinc-400">{done}/{tasks.length} done</span>
          </div>
          <ul className="space-y-1">
            {shown.map((t) => (
              <li key={t.taskId} className="flex items-center gap-2 text-label">
                <span className={`grid size-3.5 shrink-0 place-items-center rounded-[3px] border ${t.status === 'completed' ? 'border-brand-600 bg-brand-600 text-white dark:border-brand-500 dark:bg-brand-500' : 'border-zinc-300 dark:border-zinc-600'}`}>
                  {t.status === 'completed' ? <Check className="size-2.5" strokeWidth={3.5} aria-hidden /> : null}
                </span>
                <Link href={`/tasks/${encodeURIComponent(t.taskId)}`} className={`min-w-0 flex-1 truncate no-underline hover:underline ${t.status === 'completed' ? 'text-zinc-500 dark:text-zinc-400' : 'text-ink dark:text-zinc-100'}`}>{t.title}</Link>
                {t.role ? <span className="hidden shrink-0 text-caption text-zinc-500 sm:inline dark:text-zinc-400">{ROLES[t.role] ?? t.role}</span> : null}
                <StatusIcon status={t.status} scope="task" className="size-3.5" />
              </li>
            ))}
          </ul>
          {tasks.length > shown.length ? <Link href={tasksHref} className="mt-1.5 inline-block text-label">+{tasks.length - shown.length} more tasks</Link> : null}
          <p className="mt-2 border-t border-line pt-2 text-caption text-zinc-500 dark:border-line-dark dark:text-zinc-400">
            {planApproved ? <>Approved by {actorLabel(planApproved.by).label}</> : 'Waiting for plan approval before the agents start.'}
          </p>
        </div>
      </AgentCard>
    ));
  }

  if (result) {
    place(firstTo('verifying', 'awaiting_approval', 'releasing', 'done'), (
      <AgentCard key="result" role="developer" name={ROLES.developer ?? 'Developer Agent'} at={result.updatedAt} lead="The change is in.">
        <Link href={result.href} className="block rounded-lg border border-line px-3 py-2.5 text-ink no-underline transition-colors hover:bg-hover hover:no-underline dark:border-line-dark dark:text-zinc-100 dark:hover:bg-hover-dark">
          <span className="flex items-center gap-2 text-label">
            <GitPullRequestArrow className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-medium">{result.pr ? `#${result.pr.number} ` : ''}{result.title}</span>
            <span className="shrink-0 font-mono text-caption"><span className="text-emerald-600 dark:text-emerald-400">+{result.additions}</span> <span className="text-red-600 dark:text-red-400">−{result.deletions}</span></span>
          </span>
          <span className="mt-1 block pl-6 text-caption text-zinc-500 dark:text-zinc-400">{result.files} file{result.files === 1 ? '' : 's'} changed</span>
        </Link>
      </AgentCard>
    ));
  }

  const owner = stageOwner(current);
  return (
    <ol className="space-y-4" aria-label="Activity">
      {ts.map((t, i) => (
        <li key={`${t.at}-${i}`} className="space-y-4">
          <div className="text-label">
            <p className="flex items-center gap-2 text-zinc-600 dark:text-zinc-300">
              <StatusIcon status={t.to} className="size-4" />
              <span className="min-w-0">
                <ActorName actor={t.actor} />{' '}
                {t.from === null ? 'filed this work item' : <>moved it from <span className="font-medium text-zinc-800 dark:text-zinc-100">{stage(t.from)}</span> to <span className="font-medium text-zinc-800 dark:text-zinc-100">{stage(t.to)}</span></>}
              </span>
              <When iso={t.at} />
            </p>
            {t.reason && t.from !== null ? <p className="mt-0.5 line-clamp-2 pl-6 text-label text-zinc-500 italic dark:text-zinc-400">{t.reason}</p> : null}
            {i < ts.length - 1 ? <Handoff owner={stageOwner(t.to)} /> : null}
          </div>
          {anchors.get(i) ?? null}
        </li>
      ))}
      {tail.map((n, i) => <li key={`tail-${i}`}>{n}</li>)}
      {owner.kind !== 'none' ? (
        <li className="flex items-center gap-2 pl-0.5 text-label text-zinc-500 dark:text-zinc-400">
          <HolderBadge status={current} withName />
        </li>
      ) : null}
    </ol>
  );
}
