'use client';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';
import { optionNeedsText } from '@/lib/work';
import { AnswerText } from './answer-text';

export interface QuestionLike {
  questionId: string; text: string; options: { id: string; label: string; description?: string | undefined }[]; recommendedOptionId: string | null;
  recommendationRationale: string | null; blocking: boolean;
  /** Why the question is asked / what the answer changes (older questions have none). */
  context?: string | null | undefined; status: 'open' | 'answered' | 'expired' | 'cancelled'; answer: string | null;
}

/** Open clarification question: options as selectable rows, the recommended one preselected and labelled. */
export function QuestionCard({ q, canAnswer }: { q: QuestionLike; canAnswer: boolean }) {
  const router = useRouter();
  const [option, setOption] = useState(q.recommendedOptionId ?? '');
  const answer = trpc.questions.answer.useMutation({ onSuccess: () => router.refresh() });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const text = String(new FormData(e.currentTarget).get('answer') ?? '').trim();
    answer.mutate({ id: q.questionId, ...(option ? { optionId: option } : {}), ...(text ? { answer: text } : {}) });
  }
  if (q.status !== 'open') return <AnsweredQuestion q={q} />;
  return (
    <article className={`panel p-4 sm:p-5 ${q.blocking ? 'border-l-[3px] border-l-amber-500 dark:border-l-amber-400' : ''}`} aria-label="Question">
      {q.blocking ? <p className="mb-1.5 text-xs font-medium text-amber-700 dark:text-amber-400">Blocks the spec</p> : null}
      <p className="text-[15px] leading-6 font-medium">{q.text}</p>
      {q.context ? <p className="mt-1 text-[13px] leading-5 text-zinc-600 dark:text-zinc-300"><span className="font-medium">Why we ask: </span>{q.context}</p> : null}
      <form onSubmit={submit} className="mt-3 space-y-3">
        {q.options.length ? (
          <fieldset className="space-y-1.5">
            <legend className="sr-only">Options</legend>
            {q.options.map((o) => (
              <label key={o.id} className={`flex cursor-pointer items-start gap-2.5 rounded-[10px] border px-3 py-2 transition-colors ${option === o.id
                ? 'border-brand-500 bg-brand-50/60 dark:border-brand-400 dark:bg-brand-950/40' : 'border-line hover:bg-zinc-50 dark:border-line-dark dark:hover:bg-hover-dark'}`}>
                <input type="radio" name={`opt-${q.questionId}`} value={o.id} checked={option === o.id} onChange={() => setOption(o.id)} className="mt-1" disabled={!canAnswer} />
                <span className="min-w-0">
                  <span className="font-medium">{o.label}</span>
                  {o.id === q.recommendedOptionId ? <span className="new-badge ml-2">Recommended</span> : null}
                  {o.description ? <span className="muted block text-[13px] leading-5">{o.description}</span> : null}
                </span>
              </label>
            ))}
          </fieldset>
        ) : null}
        {q.recommendationRationale ? (
          <details className="text-[13px]">
            <summary className="muted cursor-pointer select-none">Why this is recommended</summary>
            <p className="mt-1 text-zinc-600 dark:text-zinc-300">{q.recommendationRationale}</p>
          </details>
        ) : null}
        <AnswerText needsText={optionNeedsText(q.options.find((o) => o.id === option)?.label)} disabled={!canAnswer} />
        <div className="flex items-center gap-3">
          <button className="btn" disabled={!canAnswer || answer.isPending}>Send answer</button>
          <MutationStatus error={answer.error} pending={answer.isPending} />
        </div>
      </form>
    </article>
  );
}

/** Answered / expired / cancelled question: one compact row (question → answer). */
export function AnsweredQuestion({ q }: { q: QuestionLike }) {
  const opt = q.options.find((o) => o.id === q.answer)?.label;
  return (
    <div className="py-3 text-sm">
      <p className="text-zinc-600 dark:text-zinc-300">{q.text}</p>
      <p className="mt-1 font-medium">
        {q.status === 'answered' ? <>→ {opt ?? q.answer ?? '-'}</> : <span className="muted font-normal">{q.status === 'expired' ? 'Expired without an answer' : 'Cancelled'}</span>}
      </p>
    </div>
  );
}
