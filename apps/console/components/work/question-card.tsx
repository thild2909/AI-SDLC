'use client';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge } from '@/components/ui';
import { trpc } from '@/lib/trpc/react';
import { optionNeedsText } from '@/lib/work';
import { AnswerText } from './answer-text';

export interface QuestionLike {
  questionId: string; text: string; options: { id: string; label: string; description?: string | undefined }[]; recommendedOptionId: string | null;
  recommendationRationale: string | null; blocking: boolean; status: 'open' | 'answered' | 'expired'; answer: string | null;
}

/** Clarification question with options; the recommended option is preselected and labelled. */
export function QuestionCard({ q, canAnswer }: { q: QuestionLike; canAnswer: boolean }) {
  const router = useRouter();
  const [option, setOption] = useState(q.recommendedOptionId ?? '');
  const answer = trpc.questions.answer.useMutation({ onSuccess: () => router.refresh() });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const text = String(new FormData(e.currentTarget).get('answer') ?? '').trim();
    answer.mutate({ id: q.questionId, ...(option ? { optionId: option } : {}), ...(text ? { answer: text } : {}) });
  }
  return (
    <article className="rounded-md border border-zinc-200 p-3 dark:border-zinc-700" aria-label={`Question ${q.questionId}`}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Badge value={q.status} />{q.blocking ? <Badge value="blocking" tone="bad" /> : null}
        <span className="mono muted">{q.questionId}</span>
      </div>
      <p className="mb-2 font-medium">{q.text}</p>
      {q.status !== 'open' ? <p className="text-sm">Answer: <strong>{q.answer ?? '—'}</strong></p> : (
        <form onSubmit={submit} className="space-y-2">
          <fieldset className="space-y-1">
            <legend className="sr-only">Options</legend>
            {q.options.map((o) => (
              <label key={o.id} className="flex items-start gap-2">
                <input type="radio" name={`opt-${q.questionId}`} value={o.id} checked={option === o.id} onChange={() => setOption(o.id)} className="mt-1" disabled={!canAnswer} />
                <span>{o.label}{o.id === q.recommendedOptionId ? <span className="ml-2 rounded bg-indigo-100 px-1.5 text-xs font-semibold text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200">Recommended</span> : null}
                  {o.description ? <span className="muted block text-xs">{o.description}</span> : null}</span>
              </label>
            ))}
          </fieldset>
          {q.recommendationRationale ? <p className="muted text-xs">Why recommended: {q.recommendationRationale}</p> : null}
          <AnswerText needsText={optionNeedsText(q.options.find((o) => o.id === option)?.label)} disabled={!canAnswer} />
          <div className="flex items-center gap-2">
            <button className="btn" disabled={!canAnswer || answer.isPending}>Answer</button>
            <MutationStatus error={answer.error} pending={answer.isPending} />
          </div>
        </form>
      )}
    </article>
  );
}
