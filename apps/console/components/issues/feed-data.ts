/**
 * Server-side loader for a work item's activity feed (detail + questions + plan approval + result change set),
 * shared by the work item page and the project board's peek panel.
 */
import 'server-only';
import { isWorkItemResult, pullRequestOf } from '@/app/work/[id]/result-shared';
import { settle } from '@/lib/errors';
import type { ServerApi } from '@/lib/server/trpc';
import type { FeedResult } from './activity';

export async function loadFeedExtras(client: ServerApi, workItemId: string, planId: string | null) {
  const [questions, plan, reviews] = await Promise.all([
    settle(client.workItems.questions.query({ id: workItemId })),
    planId ? settle(client.plans.get.query({ id: planId })) : Promise.resolve(null),
    settle(client.reviews.list.query({ workItemId, limit: 50 })),
  ]);
  const primary = reviews.ok ? reviews.data.items.find((c) => isWorkItemResult(c, workItemId)) ?? null : null;
  const result: FeedResult | null = primary ? {
    title: primary.title, href: `/reviews/${encodeURIComponent(primary.changeSetId)}`, additions: primary.stats.additions,
    deletions: primary.stats.deletions, files: primary.stats.files, pr: pullRequestOf(primary.url), updatedAt: primary.updatedAt,
  } : null;
  const approval = plan?.ok && plan.data.approval ? { by: plan.data.approval.approvedBy, at: plan.data.approval.approvedAt } : null;
  return { questions, plan, approval, result };
}
