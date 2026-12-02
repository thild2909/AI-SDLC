/**
 * Server data for the Engineering SDLC pages: projects, a sample of work items, and for the active ones what the
 * platform knows — per-step state and record counts (`deliverables.summary`) and open Inbox items (a person is the
 * next actor). Step states and the per-step counts are computed from those facts (lib/engineering resolveStepState).
 */
import { ENGINEERING_STEPS, resolveStepState, type StepFacts } from '@/lib/engineering';
import { settle } from '@/lib/errors';
import { api } from '@/lib/server/trpc';

/** Work items sampled (platform page cap): the most recently updated ones. */
export const SDLC_SAMPLE = 200;
/** Work items per `deliverables.summary` call (platform limit). */
export const READINESS_LIMIT = 20;
/** Active (not finished) work items whose step state is read from the platform. */
export const ACTIVE_LIMIT = 100;
/** Statuses whose steps are all settled: the status alone says where the item is. */
const SETTLED = new Set(['done', 'rejected', 'cancelled']);

export interface StepReadiness { ready: number; total: number; notApplicable: number; state: string }
export type Readiness = Map<string, Map<number, StepReadiness>>;

export async function loadSdlc(projectId?: string) {
  const client = await api();
  const [projects, work, inbox] = await Promise.all([
    settle(client.projects.list.query()),
    // Stories only: epics / features are backlog containers (their page redirects to /backlog) and would crowd the sample.
    settle(client.workItems.list.query({ limit: SDLC_SAMPLE, level: 'story', ...(projectId ? { projectId } : {}) })),
    settle(client.inbox.list.query({ status: 'open', limit: 200 })),
  ]);
  const items = work.ok ? [...work.data.items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) : [];
  const waiting = new Set(inbox.ok ? (inbox.data.items as Array<{ workItemId?: string | null }>).map((i) => i.workItemId).filter((x): x is string => !!x) : []);
  const readiness = await loadReadiness(items.filter((w) => !SETTLED.has(w.status)).slice(0, ACTIVE_LIMIT).map((w) => w.workItemId));
  const facts = (wi: string): StepFacts => ({ steps: readiness.get(wi), waiting: waiting.has(wi) });

  const counts = new Map<number, { now: number; waiting: number }>(ENGINEERING_STEPS.map((s) => [s.step, { now: 0, waiting: 0 }]));
  for (const w of items) {
    for (const s of ENGINEERING_STEPS) {
      const st = resolveStepState(w.status, s.step, facts(w.workItemId));
      if (st !== 'current' && st !== 'waiting') continue;
      const c = counts.get(s.step)!;
      c.now += 1;
      if (st === 'waiting') c.waiting += 1;
    }
  }
  const projectName = new Map(projects.ok ? projects.data.items.map((p) => [p.projectId, p.name] as const) : []);
  return { projects, work, items, counts, projectName, readiness, facts, partial: work.ok && !!work.data.nextCursor };
}

/**
 * Recorded deliverables and step state per work item and step (steps 1–7; platform `deliverables.summary`, in calls
 * of READINESS_LIMIT). Best effort: a platform without the deliverables API, or an error, leaves the work items out
 * and the pages fall back to the status-based state.
 */
export async function loadReadiness(workItemIds: string[]): Promise<Readiness> {
  const ids = [...new Set(workItemIds)];
  const out: Readiness = new Map();
  if (!ids.length) return out;
  const client = await api();
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += READINESS_LIMIT) chunks.push(ids.slice(i, i + READINESS_LIMIT));
  const results = await Promise.all(chunks.map((c) => settle(client.deliverables.summary.query({ workItemIds: c }))));
  for (const res of results) {
    if (!res.ok) continue;
    for (const it of res.data.items) {
      out.set(it.workItemId, new Map(it.steps.map((s) => [s.step, { ready: s.ready, total: s.total, notApplicable: (s as { notApplicable?: number }).notApplicable ?? 0, state: s.state }])));
    }
  }
  return out;
}
