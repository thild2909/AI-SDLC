/**
 * End-to-end traceability chain (platform `traceability.get`, docs/modules/traceability.md):
 * requirements → stories → design → tasks → agent runs → commits / PRs → tests → releases → incidents → feedback.
 * The platform returns the knowledge-service JSON as-is; these are its shapes.
 */
import type { Tone } from './status';

export type GapSeverity = 'error' | 'warning' | 'info';
export interface TraceGap { code: string; severity: GapSeverity; message: string; nodeKind: string; ref: string; workItemId?: string }
export interface TraceTest { kind: string; ref: string; state: string | null; method?: string | null }
export interface TraceRequirement {
  nodeId: string; reqId: string; specId: string | null; type: 'business' | 'functional' | 'non_functional' | 'acceptance'; text: string; priority?: string | null;
  state: string | null; acceptance: string[]; tests: TraceTest[]; implementedBy: string[]; tested: boolean;
}
export interface TraceDesign { ref: string; schema: string | null; role: string | null; taskId: string | null; evidenceId: string | null; summary: string | null; acceptanceRefs: string[] }
export interface TraceChange { repo: string | null; sha: string | null; prUrl: string | null; prNumber?: number | null; state?: string | null }
export interface TraceTask {
  taskId: string; title: string; role: string; state: string | null; status: string | null; failures: number;
  agentRuns: Array<{ ref: string; state: string | null; outcome: string | null }>; codeChanges: TraceChange[]; testRuns: Array<{ ref: string; method: string | null; state: string | null }>;
}
export interface TraceIncident { incidentId: string; title: string; severity: string | null; state: string | null; status: string | null; environment: string | null; feedback: Array<{ workItemId: string; title: string; status: string | null; state: string | null }> }
export interface TraceRelease { releaseId: string; version: string | null; title: string; state: string | null; status: string | null; environment: string | null; monitoringSignals?: number; incidents: TraceIncident[] }
export interface TraceItem {
  workItemId: string; title: string; level: 'epic' | 'feature' | 'story'; kind: string | null; status: string; state: string | null; riskTier: string | null;
  parentId: string | null; dependsOn: string[]; requirements: TraceRequirement[]; specs: Array<{ specId: string | null; version: string | null }>;
  designs: TraceDesign[]; tasks: TraceTask[]; codeChanges: TraceChange[]; releases: TraceRelease[]; gaps: TraceGap[];
}
export interface PersistedRequirement { requirementId: string; kind: string; text: string; priority: string | null; acceptanceRefs: string[]; status: string; specId: string; specVersion: number }
export interface TraceChain {
  root: { kind: 'project' | 'work_item'; ref: string; title: string; level: string | null };
  projectId: string | null; items: TraceItem[]; gaps: TraceGap[];
  summary: Partial<Record<'workItems' | 'stories' | 'requirements' | 'requirementsTested' | 'designs' | 'tasks' | 'agentRuns' | 'codeChanges' | 'testRuns' | 'testsFailed' | 'releases' | 'incidents' | 'feedbackItems' | 'gaps', number>>
    & { gapsBySeverity?: Partial<Record<GapSeverity, number>>; requirementCoverage?: number | null };
  requirements?: PersistedRequirement[];
  projection?: { lastSeq: number; updatedAt: string | null; lastError: string | null; projected: number };
  degraded?: 'not_projected' | 'knowledge_unavailable';
}

export const GAP_TONE: Record<GapSeverity, Tone> = { error: 'bad', warning: 'warn', info: 'info' };
export const REQ_LABEL: Record<TraceRequirement['type'], string> = { business: 'BR', functional: 'FR', non_functional: 'NFR', acceptance: 'AC' };
export const REQ_KIND_LABEL: Record<string, string> = { business: 'BR', functional: 'FR', non_functional: 'NFR' };

export const GAP_LABEL: Record<string, string> = {
  requirement_without_test: 'Requirement without test',
  requirement_without_acceptance: 'Requirement without acceptance criterion',
  story_without_requirements: 'Story without requirements',
  story_without_design: 'Story without design',
  story_without_tasks: 'Story without tasks',
  task_without_code_change: 'Task without commit',
  failing_test: 'Failing test',
  done_without_release: 'Done but not released',
  release_without_monitoring_signal: 'Release without monitoring signal',
  incident_without_feedback: 'Incident without follow-up',
  container_without_children: 'No child items',
  not_projected: 'Not projected yet',
  knowledge_unavailable: 'Knowledge service unavailable',
};

/** Items in tree order (parents before children, depth for indentation); orphans of the visible set stay at depth 0. */
export function treeOrder(items: TraceItem[]): Array<{ item: TraceItem; depth: number }> {
  const ids = new Set(items.map((i) => i.workItemId));
  const kids = new Map<string, TraceItem[]>();
  const roots: TraceItem[] = [];
  for (const i of items) {
    if (i.parentId && ids.has(i.parentId)) kids.set(i.parentId, [...(kids.get(i.parentId) ?? []), i]);
    else roots.push(i);
  }
  const out: Array<{ item: TraceItem; depth: number }> = [];
  const walk = (i: TraceItem, depth: number, seen: Set<string>) => {
    if (seen.has(i.workItemId)) return;
    seen.add(i.workItemId);
    out.push({ item: i, depth });
    for (const k of kids.get(i.workItemId) ?? []) walk(k, depth + 1, seen);
  };
  const seen = new Set<string>();
  for (const r of roots) walk(r, 0, seen);
  return out;
}

export const shortSha = (sha: string | null | undefined) => (sha ? sha.slice(0, 10) : '');
export const pct = (v: number | null | undefined) => (v === null || v === undefined ? '-' : `${Math.round(v * 100)}%`);
