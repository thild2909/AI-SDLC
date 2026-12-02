/** Server data for the Engineering SDLC pages: projects + a sample of work items, and per-step counts. */
import { ENGINEERING_STEPS, currentSteps } from '@/lib/engineering';
import { settle } from '@/lib/errors';
import { api } from '@/lib/server/trpc';

/** Work items sampled (platform page cap): the most recently updated ones. */
export const SDLC_SAMPLE = 200;

export async function loadSdlc(projectId?: string) {
  const client = await api();
  const [projects, work] = await Promise.all([
    settle(client.projects.list.query()),
    // Stories only: epics / features are backlog containers (their page redirects to /backlog) and would crowd the sample.
    settle(client.workItems.list.query({ limit: SDLC_SAMPLE, level: 'story', ...(projectId ? { projectId } : {}) })),
  ]);
  const items = work.ok ? [...work.data.items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) : [];
  const counts = new Map<number, { now: number; waiting: number }>(ENGINEERING_STEPS.map((s) => [s.step, { now: 0, waiting: 0 }]));
  for (const w of items) {
    for (const n of currentSteps(w.status)) {
      const c = counts.get(n)!;
      c.now += 1;
      if (w.status === 'clarifying' || w.status === 'awaiting_approval') c.waiting += 1;
    }
  }
  const projectName = new Map(projects.ok ? projects.data.items.map((p) => [p.projectId, p.name] as const) : []);
  return { projects, work, items, counts, projectName, partial: work.ok && !!work.data.nextCursor };
}

/** Work items whose record counts are fetched per page (platform `deliverables.summary` limit). */
export const READINESS_LIMIT = 20;
export interface StepReadiness { ready: number; total: number; state: string }

/**
 * Recorded deliverables per work item and step (steps 1–7; platform `deliverables.summary`). Best effort: a platform
 * without the deliverables API, or an error, yields an empty map and the pages fall back to the status-based state.
 */
export async function loadReadiness(workItemIds: string[]): Promise<Map<string, Map<number, StepReadiness>>> {
  const ids = [...new Set(workItemIds)].slice(0, READINESS_LIMIT);
  const out = new Map<string, Map<number, StepReadiness>>();
  if (!ids.length) return out;
  const client = await api();
  const res = await settle(client.deliverables.summary.query({ workItemIds: ids }));
  if (!res.ok) return out;
  for (const it of res.data.items) out.set(it.workItemId, new Map(it.steps.map((s) => [s.step, { ready: s.ready, total: s.total, state: s.state }])));
  return out;
}
