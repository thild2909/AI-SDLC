/**
 * Traceability projection (docs/modules/traceability.md): one platform domain event → one Knowledge Graph batch
 * (msn.ai.v1.KnowledgeService.RecordExecution, `mode: "projection"`) + the typed requirements to persist.
 *
 * State-pull: events are triggers, the CURRENT platform record (TraceFacts) is projected, so a replayed or reordered
 * event converges to the same graph (all writes are identity upserts; `retain` expires edges that no longer hold).
 *
 *   project ─CONTAINS→ epic ─CONTAINS→ feature ─CONTAINS→ story ─DEPENDS_ON→ story
 *   story ─implements→ requirement (BR/FR/NFR + AC; AC ─SATISFIES→ FR)       spec ─DERIVED_FROM→ story
 *   story ─SPAWNS→ task ─YIELDS→ design ─DERIVED_FROM→ story                 task ─YIELDS→ test_run ─tests→ AC
 *   story ─YIELDS→ code_change (merged PR)   story ─SHIPPED_IN→ release ─deploys→ environment
 *   code_change ─DERIVED_FROM→ design (design task ownership paths cover a changed file; source `derived`)
 *   incident ─AFFECTS→ release, incident ─affects→ environment, bug work item ─DERIVED_FROM→ incident (feedback)
 * Agent runs, commits and verdicts keep coming from the harness execution recorder (AI service) unchanged.
 */
import type { StoredEvent } from '../events/chain.js';
import { anyCovered } from '../impact/model.js';

export interface NodeRef { kind: string; identity: Record<string, string> }
export interface GraphNode extends NodeRef { props?: Record<string, unknown>; state?: string }
export interface GraphEdge { from: NodeRef; to: NodeRef; rel: string; source?: string }
export interface GraphAnchor { evidence: NodeRef; knowledge: NodeRef; relation: string }
export interface GraphRetain { node: NodeRef; rel: string; direction: 'out' | 'in' }
export interface GraphBatch { projectId?: string; nodes: GraphNode[]; edges: GraphEdge[]; anchors: GraphAnchor[]; retain: GraphRetain[] }

export type RequirementKind = 'business' | 'functional' | 'non_functional';
export interface SpecRequirement { requirementId: string; kind: RequirementKind; text: string; priority: string | null; acceptanceRefs: string[]; source: string | null }
export type SpecRequirementStatus = 'proposed' | 'approved' | 'rejected' | 'superseded';
export interface RequirementsWrite {
  workItemId: string; projectId: string | null; specId: string; specVersion: number; approvalId: string | null;
  status: SpecRequirementStatus; decidedBy: string | null; decidedAt: string | null; items: SpecRequirement[];
}

// ------------------------------------------------------------------ facts (current platform records)
export interface WorkItemFact {
  workItemId: string; projectId: string; title: string; kind: string; level: string; status: string; riskTier: string;
  parentWorkItemId: string | null; priority: string | null; dependsOn: string[];
}
export interface TaskFact { taskId: string; workItemId: string; title: string; role: string | null; status: string }
export interface EvidenceFact { evidenceId: string; projectId: string; subjectKind: string; subjectId: string; method: string; result: string; summary: string }
export interface ApprovalFact { approvalId: string; workItemId: string | null; action: string; decision: string | null; approver: string | null; decidedAt: string | null; details: Record<string, unknown> }
export interface SpecVersionFact { specId: string; version: number; workItemId: string; acceptance: Array<{ acId: string; statement: string }> }
export interface ReleaseFact { releaseId: string; projectId: string; version: string; title: string; status: string; environment: string | null; workItemIds: string[] }
export interface IncidentFact {
  incidentId: string; projectId: string; title: string; status: string; severity: string; classification: string;
  environment: string | null; releaseId: string | null; bugWorkItemId: string | null; suspectedWorkItemIds: string[];
}
/** Design artifact of a work item with its task's ownership paths (design → code_change links). */
export interface DesignLinkFact { evidenceId: string; ownershipPaths: string[] }
export interface MergedChangeRef { repo: string; sha: string }
export interface TraceFacts {
  /** Optional (design → code): design artifacts, latest result diff files and merged changes of a work item. */
  designs?(tenantId: string, workItemId: string): Promise<DesignLinkFact[]>;
  changedFiles?(tenantId: string, workItemId: string): Promise<string[]>;
  mergedChanges?(tenantId: string, workItemId: string): Promise<MergedChangeRef[]>;
  project(tenantId: string, projectId: string): Promise<{ projectId: string; name: string; status: string } | null>;
  workItem(tenantId: string, workItemId: string): Promise<WorkItemFact | null>;
  task(tenantId: string, taskId: string): Promise<TaskFact | null>;
  evidence(tenantId: string, evidenceId: string): Promise<EvidenceFact | null>;
  approval(tenantId: string, approvalId: string): Promise<ApprovalFact | null>;
  specVersion(tenantId: string, specId: string, version: number): Promise<SpecVersionFact | null>;
  release(tenantId: string, releaseId: string): Promise<ReleaseFact | null>;
  incident(tenantId: string, incidentId: string): Promise<IncidentFact | null>;
}

// ------------------------------------------------------------------ refs (identity attributes are strings: the KG computes keys from them)
export const ref = (kind: string, id: string): NodeRef => ({ kind, identity: { ref: id } });
export const projectRef = (id: string) => ref('project', id);
export const workItemRef = (id: string) => ref('work_item', id);
export const taskRef = (id: string) => ref('task', id);
export const specRef = (specId: string, version: number | string): NodeRef => ({ kind: 'spec', identity: { specId, version: String(version) } });
export const requirementRef = (specId: string, reqId: string): NodeRef => ({ kind: 'requirement', identity: { specId, acId: reqId } });
export const releaseRef = (projectId: string, version: string): NodeRef => ({ kind: 'release', identity: { name: projectId, version } });
export const environmentRef = (projectId: string, name: string): NodeRef => ({ kind: 'environment', identity: { name: `${projectId}/${name}` } });

// ------------------------------------------------------------------ closed state machine mappings (vocabulary.py KIND_STATES)
const WI_STATE: Record<string, string> = {
  intake: 'open', discovery: 'open', clarifying: 'open', specified: 'open', planned: 'open',
  in_progress: 'in_progress', verifying: 'in_progress', awaiting_approval: 'in_progress', releasing: 'in_progress', rolled_back: 'in_progress',
  done: 'done', rejected: 'cancelled', cancelled: 'cancelled',
};
const TASK_STATE: Record<string, string> = {
  pending: 'pending', ready: 'pending', leased: 'pending',
  running: 'running', paused: 'running', checkpointed: 'running', verifying: 'running', needs_fix: 'running', recovering: 'running', escalated: 'running',
  completed: 'completed', failed: 'failed', cancelled: 'cancelled',
};
const RELEASE_STATE: Record<string, string> = {
  draft: 'planned', pending_approval: 'planned', approved: 'planned', deploying: 'planned', verifying: 'planned', failed: 'planned',
  released: 'deployed', rolled_back: 'rolled_back', cancelled: 'cancelled', rejected: 'cancelled',
};
const INCIDENT_STATE: Record<string, string> = { open: 'open', acknowledged: 'open', mitigated: 'mitigated', resolved: 'resolved' };
export const workItemState = (s: string) => WI_STATE[s];
export const taskState = (s: string) => TASK_STATE[s];
export const releaseState = (s: string) => RELEASE_STATE[s];
export const incidentState = (s: string) => INCIDENT_STATE[s];
export function testRunState(result: string): string {
  if (result === 'passed') return 'passed';
  if (result === 'failed' || result === 'error') return 'failed';
  if (result === 'skipped') return 'skipped';
  return 'not_run';
}

/** Evidence methods that are test results (evidence.service.ts checkMethod + harness check kinds). */
export const TEST_METHODS: ReadonlySet<string> = new Set(['unit_test', 'integration_test', 'api_test', 'e2e', 'visual', 'a11y', 'contract_test', 'smoke_test', 'performance_test', 'mutation_test', 'property_test']);
/** Design output schemas of the harness (harness-runner claimcheck.go DesignSchemas) → designing role. */
export const DESIGN_SCHEMAS: Readonly<Record<string, string>> = { 'design-note@1': 'architect', 'ui-spec@1': 'designer', 'data-model@1': 'database' };

const emptyBatch = (projectId?: string): GraphBatch => ({ ...(projectId ? { projectId } : {}), nodes: [], edges: [], anchors: [], retain: [] });
const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);

// ------------------------------------------------------------------ requirements of a spec approval package
const KIND_ALIASES: Record<string, RequirementKind> = {
  business: 'business', br: 'business', functional: 'functional', fr: 'functional', non_functional: 'non_functional', nonfunctional: 'non_functional', nfr: 'non_functional',
  'non-functional': 'non_functional',
};
export function normalizeRequirementKind(kind: string, id = ''): RequirementKind | null {
  const k = KIND_ALIASES[kind.trim().toLowerCase()];
  if (k) return k;
  const p = /^(BR|FR|NFR)[-_]/i.exec(id)?.[1]?.toLowerCase();
  return p ? KIND_ALIASES[p] ?? null : null;
}

/** Typed BR / FR / NFR requirements of a spec package (`requirements` of the orchestrator `spec:` approval). */
export function parseRequirements(raw: unknown): SpecRequirement[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<string, SpecRequirement>();
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const requirementId = str(o.id ?? o.requirement_id ?? o.requirementId).trim().slice(0, 64);
    const text = str(o.text ?? o.statement).trim();
    const kind = normalizeRequirementKind(str(o.kind ?? o.type), requirementId);
    if (!requirementId || !text || !kind) continue;
    out.set(requirementId, {
      requirementId, kind, text: text.slice(0, 4000), priority: str(o.priority).trim() || null,
      acceptanceRefs: strs(o.acceptance_refs ?? o.acceptanceRefs).slice(0, 50), source: str(o.source).trim() || null,
    });
  }
  return [...out.values()];
}

export function parseAcceptance(raw: unknown): Array<{ acId: string; statement: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((a) => {
    if (!a || typeof a !== 'object') return [];
    const o = a as Record<string, unknown>;
    const acId = str(o.id ?? o.ac_id ?? o.acId).trim();
    return acId ? [{ acId, statement: str(o.statement ?? o.stmt ?? o.text).slice(0, 1000) }] : [];
  });
}

/** Design artifact of a `harness_completion` evidence (its summary is the JSON of the completion data, maybe truncated). */
export function designOf(summary: string): { schema: string; acceptanceRefs: string[]; excerpt: string } | null {
  let schema = '';
  let refs: string[] = [];
  let excerpt = '';
  try {
    const d = JSON.parse(summary) as Record<string, unknown>;
    schema = str(d.output_schema);
    const art = (d.design_artifact ?? {}) as Record<string, unknown>;
    const collect = (xs: unknown) => (Array.isArray(xs) ? xs.flatMap((x) => strs((x as Record<string, unknown> | null)?.acceptance_refs)) : []);
    refs = [...new Set([...collect(art.screens), ...collect(art.entities)])];
    excerpt = str(art.interface_contract) || strs(art.user_flows).join('; ') || strs((Array.isArray(art.entities) ? art.entities : []).map((e) => (e as Record<string, unknown>)?.name)).join(', ');
  } catch {
    schema = /"output_schema"\s*:\s*"([a-z-]+@\d+)"/.exec(summary)?.[1] ?? '';
  }
  return DESIGN_SCHEMAS[schema] ? { schema, acceptanceRefs: refs.slice(0, 50), excerpt: excerpt.slice(0, 300) } : null;
}

// ------------------------------------------------------------------ batches
export function workItemBatch(wi: WorkItemFact): GraphBatch {
  const b = emptyBatch(wi.projectId);
  const me = workItemRef(wi.workItemId);
  b.nodes.push({ ...projectRef(wi.projectId) });
  const state = workItemState(wi.status);
  b.nodes.push({ ...me, ...(state ? { state } : {}), props: { workItemId: wi.workItemId, title: wi.title, kind: wi.kind, level: wi.level, status: wi.status, riskTier: wi.riskTier, priority: wi.priority, projectId: wi.projectId } });
  b.edges.push({ from: wi.parentWorkItemId ? workItemRef(wi.parentWorkItemId) : projectRef(wi.projectId), to: me, rel: 'CONTAINS' });
  for (const d of wi.dependsOn) b.edges.push({ from: me, to: workItemRef(d), rel: 'DEPENDS_ON' });
  b.retain.push({ node: me, rel: 'CONTAINS', direction: 'in' }, { node: me, rel: 'DEPENDS_ON', direction: 'out' });
  return b;
}

function taskBatch(t: TaskFact, projectId?: string): GraphBatch {
  const b = emptyBatch(projectId);
  const state = taskState(t.status);
  b.nodes.push({ ...taskRef(t.taskId), ...(state ? { state } : {}), props: { title: t.title.slice(0, 200), role: t.role ?? '', status: t.status, work_item_id: t.workItemId } });
  b.edges.push({ from: workItemRef(t.workItemId), to: taskRef(t.taskId), rel: 'SPAWNS' });
  return b;
}

/** Spec package (`spec:<workItemId>` approval details or a platform spec version) → spec, requirements, anchors. */
export function specBatch(p: { workItemId: string; projectId?: string; specId: string; version: number; approved: boolean; requirements: SpecRequirement[]; acceptance: Array<{ acId: string; statement: string }> }): GraphBatch {
  const b = emptyBatch(p.projectId);
  const wi = workItemRef(p.workItemId);
  const spec = specRef(p.specId, p.version);
  const st = p.approved ? { state: 'approved' } : {};
  b.nodes.push({ ...spec, props: { workItemId: p.workItemId } });
  b.edges.push({ from: spec, to: wi, rel: 'DERIVED_FROM' });
  for (const r of p.requirements) {
    b.nodes.push({ ...requirementRef(p.specId, r.requirementId), ...st, props: { type: r.kind, reqId: r.requirementId, text: r.text, priority: r.priority, acceptanceRefs: r.acceptanceRefs, source: r.source, workItemId: p.workItemId, specVersion: p.version } });
    b.anchors.push({ evidence: wi, knowledge: requirementRef(p.specId, r.requirementId), relation: 'implements' });
  }
  const acIds = new Set(p.acceptance.map((a) => a.acId));
  for (const a of p.acceptance) {
    b.nodes.push({ ...requirementRef(p.specId, a.acId), ...st, props: { statement: a.statement, workItemId: p.workItemId, specVersion: p.version } });
    b.anchors.push({ evidence: wi, knowledge: requirementRef(p.specId, a.acId), relation: 'implements' });
  }
  for (const r of p.requirements) for (const ac of r.acceptanceRefs) {
    if (acIds.has(ac) && ac !== r.requirementId) b.edges.push({ from: requirementRef(p.specId, ac), to: requirementRef(p.specId, r.requirementId), rel: 'SATISFIES' });
  }
  return b;
}

function merge(...bs: GraphBatch[]): GraphBatch {
  const out = emptyBatch(bs.find((b) => b.projectId)?.projectId);
  for (const b of bs) { out.nodes.push(...b.nodes); out.edges.push(...b.edges); out.anchors.push(...b.anchors); out.retain.push(...b.retain); }
  return out;
}

export interface Projection { batch?: GraphBatch; requirements?: RequirementsWrite }

const SPEC_ACTION = /^spec:(.+)$/;
const WORK_ITEM_EVENTS = new Set(['work_item.created', 'work_item.state_changed', 'work_item.backlog_updated', 'work_item.dependencies_changed', 'work_item.risk_raised', 'work_item.rework_requested', 'risk.assessed']);
const RELEASE_EVENTS = new Set(['release.created', 'release.updated', 'release.submitted', 'release.status_changed', 'deployment.succeeded', 'deployment.failed', 'deployment.cancelled', 'rollback.completed', 'rollback.failed']);
const INCIDENT_EVENTS = new Set(['incident.opened', 'incident.updated', 'incident.resolved', 'incident.bug_created']);

/** Event types the projector reacts to (others only advance the cursor). */
export function isProjected(eventType: string): boolean {
  return WORK_ITEM_EVENTS.has(eventType) || RELEASE_EVENTS.has(eventType) || INCIDENT_EVENTS.has(eventType)
    || ['project.created', 'project.repository_connected', 'work_item.result_merged', 'task.state_changed', 'task.leased', 'evidence.created', 'evidence.bound',
      'approval.requested', 'approval.decided', 'approval.expired', 'spec.approved'].includes(eventType);
}

/** Project one domain event. Returns nothing for events outside the traceability chain or whose record is gone. */
export async function projectEvent(tenantId: string, e: StoredEvent, facts: TraceFacts): Promise<Projection> {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const t = e.eventType;
  if (t === 'project.created' || t === 'project.repository_connected') {
    const pr = e.projectId ? await facts.project(tenantId, e.projectId) : null;
    if (!pr) return {};
    const b = emptyBatch(pr.projectId);
    b.nodes.push({ ...projectRef(pr.projectId), props: { name: pr.name, status: pr.status, projectId: pr.projectId } });
    return { batch: b };
  }
  if (WORK_ITEM_EVENTS.has(t)) {
    const wi = e.workItemId ? await facts.workItem(tenantId, e.workItemId) : null;
    return wi ? { batch: workItemBatch(wi) } : {};
  }
  if (t === 'work_item.result_merged') {
    const sha = str(p.sha); const repo = str(p.repo);
    if (!e.workItemId || !sha || !repo) return {};
    const b = emptyBatch(e.projectId);
    const change: NodeRef = { kind: 'code_change', identity: { repo, sha } };
    b.nodes.push({ ...change, state: 'merged', props: { prUrl: str(p.url), prNumber: p.number ?? null, mergedAt: str(p.mergedAt), workItemId: e.workItemId } });
    b.edges.push({ from: workItemRef(e.workItemId), to: change, rel: 'YIELDS' });
    // design → code: the merged change is DERIVED_FROM the story's designs whose task owns a changed file (or, without
    // ownership scope / file list, every design of the story)
    if (facts.designs) {
      const files = facts.changedFiles ? await facts.changedFiles(tenantId, e.workItemId) : [];
      for (const d of await facts.designs(tenantId, e.workItemId)) {
        if (designLinksChange(d.ownershipPaths, files)) b.edges.push({ from: change, to: ref('design', d.evidenceId), rel: 'DERIVED_FROM', source: 'derived' });
      }
    }
    return { batch: b };
  }
  if (t === 'task.state_changed' || t === 'task.leased') {
    const task = e.taskId ? await facts.task(tenantId, e.taskId) : null;
    return task ? { batch: taskBatch(task, e.projectId) } : {};
  }
  if (t === 'evidence.created') {
    const id = str(p.evidenceId);
    const ev = id ? await facts.evidence(tenantId, id) : null;
    if (!ev || ev.subjectKind !== 'task') return {};
    const task = await facts.task(tenantId, ev.subjectId);
    if (!task) return {};
    const b = taskBatch(task, ev.projectId);
    if (ev.method === 'harness_completion') {
      const d = designOf(ev.summary);
      if (!d) return {};
      const design = ref('design', ev.evidenceId);
      b.nodes.push({ ...design, props: { schema: d.schema, role: task.role ?? DESIGN_SCHEMAS[d.schema], taskId: task.taskId, evidenceId: ev.evidenceId, summary: d.excerpt, acceptanceRefs: d.acceptanceRefs, workItemId: task.workItemId } });
      b.edges.push({ from: taskRef(task.taskId), to: design, rel: 'YIELDS' }, { from: design, to: workItemRef(task.workItemId), rel: 'DERIVED_FROM' });
      // a design recorded after the story's change was merged (rework) links to the already-merged changes too
      if (facts.mergedChanges && facts.designs) {
        const merged = await facts.mergedChanges(tenantId, task.workItemId);
        const mine = merged.length ? (await facts.designs(tenantId, task.workItemId)).find((x) => x.evidenceId === ev.evidenceId) : undefined;
        const files = mine && facts.changedFiles ? await facts.changedFiles(tenantId, task.workItemId) : [];
        if (mine && designLinksChange(mine.ownershipPaths, files)) {
          for (const m of merged) b.edges.push({ from: { kind: 'code_change', identity: { repo: m.repo, sha: m.sha } }, to: design, rel: 'DERIVED_FROM', source: 'derived' });
        }
      }
      return { batch: b };
    }
    if (TEST_METHODS.has(ev.method)) {
      const run = ref('test_run', ev.evidenceId);
      b.nodes.push({ ...run, state: testRunState(ev.result), props: { method: ev.method, result: ev.result, taskId: task.taskId, evidenceId: ev.evidenceId, workItemId: task.workItemId } });
      b.edges.push({ from: taskRef(task.taskId), to: run, rel: 'YIELDS' });
      return { batch: b };
    }
    return {};
  }
  if (t === 'evidence.bound') {
    if (str(p.targetKind) !== 'acceptance_criterion') return {};
    const target = str(p.targetId); const cut = target.indexOf(':');
    if (cut <= 0) return {};
    const ev = await facts.evidence(tenantId, str(p.evidenceId));
    if (!ev || !TEST_METHODS.has(ev.method)) return {};
    const b = emptyBatch(ev.projectId);
    const run = ref('test_run', ev.evidenceId);
    b.nodes.push({ ...run, state: testRunState(ev.result), props: { method: ev.method, result: ev.result, evidenceId: ev.evidenceId } });
    b.anchors.push({ evidence: run, knowledge: requirementRef(target.slice(0, cut), target.slice(cut + 1)), relation: 'tests' });
    return { batch: b };
  }
  if (t === 'approval.requested' || t === 'approval.decided' || t === 'approval.expired') {
    const m = SPEC_ACTION.exec(str(p.action));
    if (!m) return {};
    const a = await facts.approval(tenantId, str(p.approvalId));
    if (!a) return {};
    const d = a.details ?? {};
    const specId = str(d.spec_id ?? d.specId);
    const version = Number(d.spec_version ?? d.specVersion ?? 0) || 0;
    const workItemId = a.workItemId ?? m[1]!;
    if (!specId) return {};
    const approved = a.decision === 'approved';
    const status: SpecRequirementStatus = approved ? 'approved' : a.decision ? 'rejected' : 'proposed';
    const requirements = parseRequirements(d.requirements);
    const wi = await facts.workItem(tenantId, workItemId);
    const projectId = wi?.projectId ?? e.projectId ?? null;
    const batch = specBatch({ workItemId, ...(projectId ? { projectId } : {}), specId, version, approved, requirements, acceptance: parseAcceptance(d.acceptance) });
    return {
      batch: wi ? merge(workItemBatch(wi), batch) : batch,
      requirements: { workItemId, projectId, specId, specVersion: version, approvalId: a.approvalId, status, decidedBy: a.approver, decidedAt: a.decidedAt, items: requirements },
    };
  }
  if (t === 'spec.approved') {
    const specId = str(p.specId); const version = Number(p.version ?? 0);
    if (!specId || !version) return {}; // orchestrator workflow events (snake_case, no record here): the approval projection covers them
    const sv = await facts.specVersion(tenantId, specId, version);
    if (!sv) return {};
    const wi = await facts.workItem(tenantId, sv.workItemId);
    return { batch: specBatch({ workItemId: sv.workItemId, ...(wi ? { projectId: wi.projectId } : {}), specId, version, approved: true, requirements: [], acceptance: sv.acceptance }) };
  }
  if (RELEASE_EVENTS.has(t)) {
    const id = str(p.releaseId);
    const r = id ? await facts.release(tenantId, id) : null;
    return r ? { batch: releaseBatch(r) } : {};
  }
  if (INCIDENT_EVENTS.has(t)) {
    const id = str(p.incidentId) || str(p.itemId);
    const inc = id ? await facts.incident(tenantId, id) : null;
    if (!inc) return {};
    const b = emptyBatch(inc.projectId);
    const me = ref('incident', inc.incidentId);
    const state = incidentState(inc.status);
    b.nodes.push({ ...me, ...(state ? { state } : {}), props: { incidentId: inc.incidentId, title: inc.title, severity: inc.severity, status: inc.status, classification: inc.classification, environment: inc.environment, releaseId: inc.releaseId, suspectedWorkItemIds: inc.suspectedWorkItemIds } });
    const parts: GraphBatch[] = [b];
    if (inc.releaseId) {
      const r = await facts.release(tenantId, inc.releaseId);
      if (r) { parts.push(releaseBatch(r)); b.edges.push({ from: me, to: releaseRef(r.projectId, r.version), rel: 'AFFECTS' }); }
    }
    if (inc.environment) b.anchors.push({ evidence: me, knowledge: environmentRef(inc.projectId, inc.environment), relation: 'affects' });
    if (inc.bugWorkItemId) {
      const bug = await facts.workItem(tenantId, inc.bugWorkItemId);
      if (bug) parts.push(workItemBatch(bug));
      b.edges.push({ from: workItemRef(inc.bugWorkItemId), to: me, rel: 'DERIVED_FROM' });
    }
    return { batch: merge(...parts) };
  }
  return {};
}

/** A design links a change when its task has no ownership scope, no file list is known, or it owns a changed file. */
export function designLinksChange(ownershipPaths: readonly string[], files: readonly string[]): boolean {
  return !ownershipPaths.length || !files.length || anyCovered(ownershipPaths, files);
}

export function releaseBatch(r: ReleaseFact): GraphBatch {
  const b = emptyBatch(r.projectId);
  const me = releaseRef(r.projectId, r.version);
  const state = releaseState(r.status);
  b.nodes.push({ ...me, ...(state ? { state } : {}), props: { releaseId: r.releaseId, title: r.title, status: r.status, environment: r.environment, version: r.version } });
  for (const w of r.workItemIds) b.edges.push({ from: workItemRef(w), to: me, rel: 'SHIPPED_IN' });
  b.retain.push({ node: me, rel: 'SHIPPED_IN', direction: 'in' });
  if (r.environment) b.anchors.push({ evidence: me, knowledge: environmentRef(r.projectId, r.environment), relation: 'deploys' });
  return b;
}
