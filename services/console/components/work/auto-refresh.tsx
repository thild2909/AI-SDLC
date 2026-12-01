'use client';
/**
 * Keeps a server-rendered work item page current while the agents move it forward: polls the lifecycle status and the
 * clarification questions, and re-renders the page (router.refresh) when either changes. Stops on terminal states.
 * Shares the `workItems.get` query cache with LiveTasks, so it adds no extra request for the status.
 */
import { useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { trpc } from '@/lib/trpc/react';
import { questionsSignature as signature } from '@/lib/work';

export function WorkItemAutoRefresh({ workItemId, status, questionsSignature, active }: {
  workItemId: string; status: string; questionsSignature: string; active: boolean;
}) {
  const router = useRouter();
  const opts = { refetchInterval: active ? 5000 : false, refetchIntervalInBackground: false } as const;
  const wi = trpc.workItems.get.useQuery({ id: workItemId }, opts);
  const qs = trpc.workItems.questions.useQuery({ id: workItemId }, opts);
  const last = useRef(`${status}|${questionsSignature}`);

  const liveStatus = wi.data?.status ?? status;
  const liveQs = qs.data ? signature(qs.data.items) : questionsSignature;
  useEffect(() => { last.current = `${status}|${questionsSignature}`; }, [status, questionsSignature]);
  useEffect(() => {
    const now = `${liveStatus}|${liveQs}`;
    if (now !== last.current) { last.current = now; router.refresh(); }
  }, [liveStatus, liveQs, router]);
  return null;
}
