/**
 * Stage-gate knowledge projector (docs/modules/knowledge.md): "knowledge must be updated + versioned when a stage
 * produces an artifact". Reads the hash-chained event log after its own cursor and, for the SDLC stage gates below,
 * upserts a PROJECT knowledge item and appends an immutable version — status `proposed` (a human approves it),
 * created_by `system:stage-gate`, idempotent by source_event (= event id) and by content hash:
 *
 *   spec approved (spec.approved / approval.decided spec:*)       → prd (requirement)  PRD/<story>     + wi:parent ─decomposed_into→ wi:child
 *   ADR accepted (architecture.adr_accepted)                       → technical_decision ADR-<n> + architecture_constraint draft CONSTRAINT/ADR-<n>
 *   architecture version approved (architecture.version_current)   → system_design ARCH/<document>
 *   design artifact approved (approval.decided design_review:*)    → ux_flow / wireframe (designer), erd (database), system_design (architect)
 *   QA sign-off (approval.decided qa_signoff*)                     → test_plan TEST-PLAN/<story> + test_case TC/<story>/<AC> + verified_by
 *   release deployed (release.status_changed → released, deployment.succeeded) → operational_note RELEASE/<v> + runbook RUNBOOK/<env>
 *   incident resolved (incident.resolved)                          → operational_note INCIDENT/<id>
 *
 * State-pull like the traceability projector: events are triggers, the CURRENT platform record is projected, so a
 * replayed event converges (same content → `unchanged`). A database failure stops the tenant's run (cursor kept
 * before the event, retried next tick).
 *
 * Cursor: persisted in knowledge.projection_cursors (migration 0053, PgStageGateCursor; in memory until 0053 is applied),
 * else seeded from the newest event that already produced a stage-gate version; without one the
 * projector starts at the tenant's chain head unless MSN_KNOWLEDGE_STAGE_GATE_BACKFILL=true.
 */
import type pino from 'pino';
import { json, optIso, optStr } from '../common/util.js';
import type { Db } from '../db/db.js';
import type { PgEventStore } from '../events/event-store.js';
import type { StoredEvent } from '../events/chain.js';
import { DESIGN_SCHEMAS, TEST_METHODS, type ApprovalFact, type TaskFact, type WorkItemFact } from '../traceability/projection.js';
import { PgTraceFacts } from '../traceability/store.js';
import { contentHash, renderBody, type ItemType, type Relation, type SdlcDomain } from './model.js';
import type { KnowledgeStore, ProjectedItem, ProjectionResult, ProjectionWrite } from './store.js';

export const STAGE_GATE_ACTOR = 'system:stage-gate';
type Row = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

// ------------------------------------------------------------------ facts
export interface SpecFact { specId: string; version: number; workItemId: string; status: string; approvedBy: string | null; approvedAt: string | null; body: Record<string, unknown> }
export interface AdrFact {
  adrId: string; projectId: string; number: number; title: string; status: string; context: string; decision: string; consequences: string; options: unknown;
  supersedesAdrId: string | null; documentId: string | null; contentHash: string; decidedBy: string | null; decidedAt: string | null;
}
export interface ArchVersionFact { documentId: string; projectId: string; title: string; description: string; version: number; summary: string; message: string; source: string; generator: string; workItemId: string | null; status: string; decidedBy: string | null }
export interface DesignEvidenceFact { evidenceId: string; projectId: string; summary: string }
export interface TestEvidenceFact { evidenceId: string; taskId: string; method: string; result: string; summary: string; boundTo: string[] }
export interface ReleaseDetailFact {
  releaseId: string; projectId: string; version: string; title: string; notes: string; status: string; environment: string | null; artifacts: unknown;
  releasedAt: string | null; workItemIds: string[];
}
export interface IncidentDetailFact {
  incidentId: string; projectId: string; title: string; status: string; severity: string; classification: string; environment: string | null; releaseId: string | null;
  resolution: string | null; resolvedBy: string | null; resolvedAt: string | null; rca: unknown; aiRca: unknown; bugWorkItemId: string | null;
}
export interface StageGateFacts {
  workItem(tenantId: string, id: string): Promise<WorkItemFact | null>;
  approval(tenantId: string, id: string): Promise<ApprovalFact | null>;
  task(tenantId: string, id: string): Promise<TaskFact | null>;
  spec(tenantId: string, specId: string, version: number): Promise<SpecFact | null>;
  latestApprovedSpec(tenantId: string, workItemId: string): Promise<SpecFact | null>;
  adr(tenantId: string, adrId: string): Promise<AdrFact | null>;
  archVersion(tenantId: string, documentId: string, version: number): Promise<ArchVersionFact | null>;
  designEvidence(tenantId: string, taskId: string): Promise<DesignEvidenceFact | null>;
  testEvidence(tenantId: string, workItemId: string): Promise<TestEvidenceFact[]>;
  release(tenantId: string, releaseId: string): Promise<ReleaseDetailFact | null>;
  incident(tenantId: string, incidentId: string): Promise<IncidentDetailFact | null>;
}

// ------------------------------------------------------------------ pure mapping
const item = (p: Omit<ProjectedItem, 'version'> & { content: Record<string, unknown>; changeNote: string }): ProjectedItem => {
  const { content, changeNote, ...rest } = p;
  const body = renderBody(p.title, content);
  return { ...rest, version: { content, body, contentHash: contentHash(content, body), changeNote } };
};
const rel = (fromRef: string, toRef: string, relation: Relation) => ({ fromRef, toRef, relation });

/** wi:parent ─decomposed_into→ wi:child for the chain up to the epic (bounded, cycle-safe). */
async function chain(tenantId: string, wi: WorkItemFact, facts: StageGateFacts) {
  const out: Array<{ fromRef: string; toRef: string; relation: Relation }> = [];
  const seen = new Set([wi.workItemId]);
  let cur: WorkItemFact | null = wi;
  for (let i = 0; i < 6 && cur?.parentWorkItemId && !seen.has(cur.parentWorkItemId); i++) {
    out.push(rel(`wi:${cur.parentWorkItemId}`, `wi:${cur.workItemId}`, 'decomposed_into'));
    seen.add(cur.parentWorkItemId);
    cur = await facts.workItem(tenantId, cur.parentWorkItemId);
  }
  return out;
}

const DESIGN_TARGETS: Record<string, Array<{ itemType: ItemType; sdlcDomain: SdlcDomain; prefix: string; when?: (a: Record<string, unknown>) => boolean }>> = {
  'ui-spec@1': [
    { itemType: 'ux_flow', sdlcDomain: 'design', prefix: 'UX' },
    { itemType: 'wireframe', sdlcDomain: 'design', prefix: 'WIREFRAME', when: (a) => arr(a.screens).length > 0 },
  ],
  'data-model@1': [{ itemType: 'erd', sdlcDomain: 'data', prefix: 'ERD' }],
  'design-note@1': [{ itemType: 'system_design', sdlcDomain: 'architecture', prefix: 'DESIGN' }],
};

function parseDesign(summary: string): { schema: string; artifact: Record<string, unknown>; truncated: boolean } | null {
  try {
    const d = JSON.parse(summary) as Record<string, unknown>;
    const schema = str(d.output_schema);
    return DESIGN_SCHEMAS[schema] ? { schema, artifact: (d.design_artifact ?? {}) as Record<string, unknown>, truncated: false } : null;
  } catch {
    const schema = /"output_schema"\s*:\s*"([a-z-]+@\d+)"/.exec(summary)?.[1] ?? '';
    return DESIGN_SCHEMAS[schema] ? { schema, artifact: { excerpt: summary.slice(0, 4000) }, truncated: true } : null;
  }
}

/** Event types that may produce knowledge (others only advance the cursor). */
export function isStageGate(eventType: string): boolean {
  return ['spec.approved', 'approval.decided', 'architecture.adr_accepted', 'architecture.version_current', 'release.status_changed', 'deployment.succeeded', 'incident.resolved'].includes(eventType);
}

async function prdProjection(tenantId: string, e: StoredEvent, facts: StageGateFacts, workItemId: string, spec: SpecFact | null, details: Record<string, unknown>): Promise<ProjectionWrite | null> {
  const wi = await facts.workItem(tenantId, workItemId);
  if (!wi?.projectId) return null;
  const specId = spec?.specId ?? str(details.spec_id ?? details.specId);
  const version = spec?.version ?? (Number(details.spec_version ?? details.specVersion ?? 0) || 0);
  if (!specId || !version) return null;
  const b = spec?.body ?? {};
  const content: Record<string, unknown> = {
    workItemId, workItemTitle: wi.title, level: wi.level, specId, specVersion: version, goal: b.goal ?? details.goal ?? null,
    acceptanceCriteria: b.acceptanceCriteria ?? details.acceptance ?? [], requirements: details.requirements ?? b.requirements ?? [],
    rules: b.rules ?? [], behaviors: b.behaviors ?? [], constraints: b.constraints ?? [], nonGoals: b.nonGoals ?? [], approvedBy: spec?.approvedBy ?? null,
  };
  const specRef = `spec:${specId}@v${version}`;
  return {
    sourceEvent: e.eventId, createdBy: STAGE_GATE_ACTOR,
    items: [item({ kb: 'project', projectId: wi.projectId, sdlcDomain: 'requirement', itemType: 'prd', itemKey: `PRD/${workItemId}`, title: `PRD — ${wi.title}`.slice(0, 300),
      sourceRef: specRef, status: 'proposed', content, changeNote: `spec ${specId} v${version} approved (${e.eventType})` })],
    relations: [rel('@0', specRef, 'derived_from'), rel('@0', `wi:${workItemId}`, 'documents'), ...(await chain(tenantId, wi, facts))],
  };
}

/** One domain event → the knowledge it produces (null = nothing / record gone). */
export async function projectStageGate(tenantId: string, e: StoredEvent, facts: StageGateFacts): Promise<ProjectionWrite | null> {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const t = e.eventType;
  const base = { sourceEvent: e.eventId, createdBy: STAGE_GATE_ACTOR };

  if (t === 'spec.approved') {
    const specId = str(p.specId); const version = Number(p.version ?? 0);
    if (!specId || !version) return null; // orchestrator workflow events (snake_case): the spec: approval covers them
    const spec = await facts.spec(tenantId, specId, version);
    return spec ? prdProjection(tenantId, e, facts, spec.workItemId, spec, {}) : null;
  }

  if (t === 'approval.decided') {
    if (str(p.decision) !== 'approved') return null;
    const action = str(p.action);
    const a = await facts.approval(tenantId, str(p.approvalId));
    if (!a || a.decision !== 'approved') return null;
    const d = a.details ?? {};
    if (action.startsWith('spec:')) {
      const workItemId = a.workItemId ?? action.slice(5);
      const specId = str(d.spec_id ?? d.specId); const version = Number(d.spec_version ?? d.specVersion ?? 0) || 0;
      const spec = specId && version ? await facts.spec(tenantId, specId, version) : null;
      return prdProjection(tenantId, e, facts, workItemId, spec, d);
    }
    if (action.startsWith('design_review:')) return designProjection(tenantId, e, facts, action.slice('design_review:'.length), a);
    if (action === 'qa_signoff' || action.startsWith('qa_signoff:')) return qaProjection(tenantId, e, facts, a.workItemId ?? action.slice('qa_signoff:'.length), a);
    return null;
  }

  if (t === 'architecture.adr_accepted') {
    const adr = await facts.adr(tenantId, str(p.adrId));
    if (!adr || adr.status !== 'accepted') return null;
    const key = `ADR-${adr.number}`;
    const content = { adrId: adr.adrId, number: adr.number, title: adr.title, status: adr.status, context: adr.context, decision: adr.decision, consequences: adr.consequences,
      options: adr.options ?? [], supersedesAdrId: adr.supersedesAdrId, documentId: adr.documentId, adrContentHash: adr.contentHash, decidedBy: adr.decidedBy, decidedAt: adr.decidedAt };
    const constraint = { statement: '', rationale: adr.decision, appliesTo: [], sourceAdr: adr.adrId,
      todo: `Complete the architecture constraint that ${key} imposes (statement, scope, how it is verified), then approve it.` };
    return {
      ...base,
      items: [
        item({ kb: 'project', projectId: adr.projectId, sdlcDomain: 'architecture', itemType: 'technical_decision', itemKey: key, title: `${key} ${adr.title}`.slice(0, 300),
          sourceRef: `adr:${adr.adrId}`, status: 'proposed', content, changeNote: `ADR ${key} accepted` }),
        item({ kb: 'project', projectId: adr.projectId, sdlcDomain: 'architecture', itemType: 'architecture_constraint', itemKey: `CONSTRAINT/${key}`, title: `Constraint from ${key} ${adr.title}`.slice(0, 300),
          sourceRef: `adr:${adr.adrId}`, status: 'draft', onlyIfAbsent: true, content: constraint, changeNote: `draft for a human to complete (${key} accepted)` }),
      ],
      relations: [
        rel('@0', `adr:${adr.adrId}`, 'documents'), rel('@1', '@0', 'derived_from'),
        ...(adr.supersedesAdrId ? [rel(`adr:${adr.adrId}`, `adr:${adr.supersedesAdrId}`, 'supersedes')] : []),
      ],
    };
  }

  if (t === 'architecture.version_current') {
    const v = await facts.archVersion(tenantId, str(p.documentId), Number(p.version ?? 0));
    if (!v) return null;
    const content = { documentId: v.documentId, title: v.title, description: v.description, version: v.version, summary: v.summary, message: v.message, source: v.source, generator: v.generator,
      workItemId: v.workItemId, approvedBy: v.decidedBy };
    return {
      ...base,
      items: [item({ kb: 'project', projectId: v.projectId, sdlcDomain: 'architecture', itemType: 'system_design', itemKey: `ARCH/${v.documentId}`, title: v.title.slice(0, 300),
        sourceRef: `arch:${v.documentId}@v${v.version}`, status: 'proposed', content, changeNote: `architecture document v${v.version} approved` })],
      relations: [rel('@0', `arch:${v.documentId}`, 'documents'), ...(v.workItemId ? [rel('@0', `wi:${v.workItemId}`, 'applies_to')] : [])],
    };
  }

  if (t === 'release.status_changed' || t === 'deployment.succeeded') {
    if (t === 'release.status_changed' && str(p.to) !== 'released') return null;
    const r = await facts.release(tenantId, str(p.releaseId));
    if (!r || r.status !== 'released') return null;
    const env = r.environment ?? 'default';
    const note = { releaseId: r.releaseId, version: r.version, title: r.title, notes: r.notes, environment: r.environment, releasedAt: r.releasedAt, workItemIds: r.workItemIds, artifacts: r.artifacts ?? [] };
    const runbook = { environment: env, lastRelease: { releaseId: r.releaseId, version: r.version, releasedAt: r.releasedAt }, artifacts: r.artifacts ?? [],
      rollback: `Roll back to the release deployed before ${r.version} from the Deployments console (manual, approval-gated).`,
      todo: 'Review the operational steps for this environment (deploy, verify, rollback, escalation) and approve.' };
    return {
      ...base,
      items: [
        item({ kb: 'project', projectId: r.projectId, sdlcDomain: 'operational', itemType: 'operational_note', itemKey: `RELEASE/${r.version}`, title: `Release ${r.version} ${r.title}`.trim().slice(0, 300),
          sourceRef: `release:${r.releaseId}`, status: 'proposed', content: note, changeNote: `release ${r.version} deployed${r.environment ? ` to ${r.environment}` : ''}` }),
        item({ kb: 'project', projectId: r.projectId, sdlcDomain: 'operational', itemType: 'runbook', itemKey: `RUNBOOK/${env}`, title: `Runbook — ${env}`,
          sourceRef: `release:${r.releaseId}`, status: 'proposed', content: runbook, changeNote: `release ${r.version} deployed` }),
      ],
      relations: [rel('@0', `release:${r.releaseId}`, 'documents'), rel('@1', '@0', 'references'), ...r.workItemIds.map((w) => rel(`wi:${w}`, `release:${r.releaseId}`, 'produces'))],
    };
  }

  if (t === 'incident.resolved') {
    const i = await facts.incident(tenantId, str(p.incidentId));
    if (!i || i.status !== 'resolved') return null;
    const content = { incidentId: i.incidentId, title: i.title, severity: i.severity, classification: i.classification, environment: i.environment, releaseId: i.releaseId,
      resolution: i.resolution, resolvedBy: i.resolvedBy, resolvedAt: i.resolvedAt, rca: i.rca ?? null, aiRca: i.aiRca ?? null, bugWorkItemId: i.bugWorkItemId };
    return {
      ...base,
      items: [item({ kb: 'project', projectId: i.projectId, sdlcDomain: 'operational', itemType: 'operational_note', itemKey: `INCIDENT/${i.incidentId}`, title: `Incident: ${i.title}`.slice(0, 300),
        sourceRef: `incident:${i.incidentId}`, status: 'proposed', content, changeNote: `incident resolved (${i.severity})` })],
      relations: [
        rel('@0', `incident:${i.incidentId}`, 'documents'),
        ...(i.releaseId ? [rel(`incident:${i.incidentId}`, `release:${i.releaseId}`, 'references')] : []),
        ...(i.bugWorkItemId ? [rel(`incident:${i.incidentId}`, `wi:${i.bugWorkItemId}`, 'produces')] : []),
      ],
    };
  }
  return null;
}

async function designProjection(tenantId: string, e: StoredEvent, facts: StageGateFacts, taskId: string, a: ApprovalFact): Promise<ProjectionWrite | null> {
  const task = await facts.task(tenantId, taskId);
  if (!task) return null;
  const ev = await facts.designEvidence(tenantId, taskId);
  if (!ev) return null;
  const d = parseDesign(ev.summary);
  if (!d) return null;
  const wi = await facts.workItem(tenantId, task.workItemId);
  const projectId = wi?.projectId ?? ev.projectId;
  if (!projectId) return null;
  const role = task.role ?? DESIGN_SCHEMAS[d.schema] ?? '';
  const targets = (DESIGN_TARGETS[d.schema] ?? []).filter((x) => !x.when || x.when(d.artifact));
  if (!targets.length) return null;
  const items = targets.map((x) => item({
    kb: 'project', projectId, sdlcDomain: x.sdlcDomain, itemType: x.itemType, itemKey: `${x.prefix}/${task.workItemId}`, title: `${x.itemType.replace(/_/g, ' ')} — ${wi?.title ?? task.title}`.slice(0, 300),
    sourceRef: `evidence:${ev.evidenceId}`, status: 'proposed',
    content: { schema: d.schema, role, taskId, workItemId: task.workItemId, evidenceId: ev.evidenceId, approvalId: a.approvalId, truncated: d.truncated,
      ...(x.itemType === 'wireframe' ? { screens: d.artifact.screens ?? [] } : { artifact: d.artifact }) },
    changeNote: `design review approved (${role || d.schema})`,
  }));
  return {
    sourceEvent: e.eventId, createdBy: STAGE_GATE_ACTOR, items,
    relations: items.flatMap((_, i) => [rel(`task:${taskId}`, `@${i}`, 'produces'), rel(`@${i}`, `wi:${task.workItemId}`, 'applies_to')]),
  };
}

async function qaProjection(tenantId: string, e: StoredEvent, facts: StageGateFacts, workItemId: string, a: ApprovalFact): Promise<ProjectionWrite | null> {
  if (!workItemId) return null;
  const wi = await facts.workItem(tenantId, workItemId);
  if (!wi?.projectId) return null;
  const spec = await facts.latestApprovedSpec(tenantId, workItemId);
  const evidence = (await facts.testEvidence(tenantId, workItemId)).filter((x) => TEST_METHODS.has(x.method));
  const acs = arr(spec?.body.acceptanceCriteria).map((x) => x as Record<string, unknown>).map((x) => ({ acId: str(x.acId ?? x.id), statement: str(x.statement), methods: arr(x.verificationMethods).map(str) })).filter((x) => x.acId);
  const results = evidence.map((x) => ({ evidenceId: x.evidenceId, taskId: x.taskId, method: x.method, result: x.result, boundTo: x.boundTo }));
  const plan = item({
    kb: 'project', projectId: wi.projectId, sdlcDomain: 'testing', itemType: 'test_plan', itemKey: `TEST-PLAN/${workItemId}`, title: `Test plan — ${wi.title}`.slice(0, 300),
    sourceRef: `approval:${a.approvalId}`, status: 'proposed',
    content: { workItemId, specId: spec?.specId ?? null, specVersion: spec?.version ?? null, acceptanceCriteria: acs, results,
      summary: { total: results.length, passed: results.filter((r) => r.result === 'passed').length, failed: results.filter((r) => r.result === 'failed' || r.result === 'error').length },
      signoff: { approvalId: a.approvalId, approver: a.approver, decidedAt: a.decidedAt } },
    changeNote: 'QA sign-off approved',
  });
  const cases = acs.map((ac) => {
    const target = spec ? `${spec.specId}:${ac.acId}` : '';
    const ev = results.filter((r) => r.boundTo.includes(target));
    return item({
      kb: 'project', projectId: wi.projectId, sdlcDomain: 'testing', itemType: 'test_case', itemKey: `TC/${workItemId}/${ac.acId}`.slice(0, 120), title: `${ac.acId} ${ac.statement}`.trim().slice(0, 300),
      sourceRef: spec ? `spec:${spec.specId}@v${spec.version}` : `wi:${workItemId}`, status: 'proposed',
      content: { workItemId, acId: ac.acId, statement: ac.statement, verificationMethods: ac.methods, results: ev.map(({ boundTo: _b, ...r }) => r),
        verdict: ev.length === 0 ? 'not_run' : ev.every((r) => r.result === 'passed') ? 'passed' : 'failed' },
      changeNote: 'QA sign-off approved',
    });
  });
  const relations = [rel(`wi:${workItemId}`, '@0', 'verified_by')];
  cases.forEach((c, i) => {
    const idx = `@${i + 1}`;
    relations.push(rel('@0', idx, 'covers'));
    if (spec) relations.push(rel(`ac:${spec.specId}/${str(c.version.content.acId)}`, idx, 'verified_by'));
    for (const r of arr(c.version.content.results)) relations.push(rel(idx, `evidence:${str((r as Record<string, unknown>).evidenceId)}`, 'execution_result'));
  });
  return { sourceEvent: e.eventId, createdBy: STAGE_GATE_ACTOR, items: [plan, ...cases], relations };
}

// ------------------------------------------------------------------ PostgreSQL facts
export class PgStageGateFacts implements StageGateFacts {
  private readonly trace: PgTraceFacts;
  constructor(private readonly db: Db) { this.trace = new PgTraceFacts(db); }
  workItem(t: string, id: string) { return this.trace.workItem(t, id); }
  approval(t: string, id: string) { return this.trace.approval(t, id); }
  task(t: string, id: string) { return this.trace.task(t, id); }
  private one(t: string, sql: string, params: unknown[]) { return this.db.withTenant(t, async (tx) => (await tx.query<Row>(sql, params)).rows[0]); }
  private toSpec = (r: Row): SpecFact => ({ specId: str(r.spec_id), version: Number(r.version), workItemId: str(r.work_item_id), status: str(r.status), approvedBy: optStr(r.approved_by) ?? null,
    approvedAt: optIso(r.approved_at) ?? null, body: json<Record<string, unknown>>(r.body) ?? {} });
  async spec(t: string, specId: string, version: number) {
    const r = await this.one(t, 'SELECT v.*, s.work_item_id FROM work.spec_versions v JOIN work.specs s ON s.spec_id = v.spec_id WHERE v.spec_id = $1 AND v.version = $2', [specId, version]);
    return r ? this.toSpec(r) : null;
  }
  async latestApprovedSpec(t: string, workItemId: string) {
    const r = await this.one(t, `SELECT v.*, s.work_item_id FROM work.spec_versions v JOIN work.specs s ON s.spec_id = v.spec_id WHERE s.work_item_id = $1 AND v.status = 'approved'
      ORDER BY v.approved_at DESC NULLS LAST, v.version DESC LIMIT 1`, [workItemId]);
    return r ? this.toSpec(r) : null;
  }
  async adr(t: string, adrId: string): Promise<AdrFact | null> {
    const r = await this.one(t, 'SELECT * FROM arch.adrs WHERE adr_id = $1', [adrId]);
    return r ? {
      adrId: str(r.adr_id), projectId: str(r.project_id), number: Number(r.number), title: str(r.title), status: str(r.status), context: str(r.context), decision: str(r.decision),
      consequences: str(r.consequences), options: json(r.options) ?? [], supersedesAdrId: optStr(r.supersedes_adr_id) ?? null, documentId: optStr(r.document_id) ?? null,
      contentHash: str(r.content_hash), decidedBy: optStr(r.decided_by) ?? null, decidedAt: optIso(r.decided_at) ?? null,
    } : null;
  }
  async archVersion(t: string, documentId: string, version: number): Promise<ArchVersionFact | null> {
    if (!documentId || !version) return null;
    const r = await this.one(t, `SELECT v.*, d.title, d.description, d.project_id FROM arch.document_versions v JOIN arch.documents d ON d.document_id = v.document_id
      WHERE v.document_id = $1 AND v.version = $2`, [documentId, version]);
    return r ? {
      documentId: str(r.document_id), projectId: str(r.project_id), title: str(r.title), description: str(r.description), version: Number(r.version), summary: str(r.summary), message: str(r.message),
      source: str(r.source), generator: str(r.generator), workItemId: optStr(r.work_item_id) ?? null, status: str(r.status), decidedBy: optStr(r.decided_by) ?? null,
    } : null;
  }
  async designEvidence(t: string, taskId: string): Promise<DesignEvidenceFact | null> {
    const r = await this.one(t, `SELECT evidence_id, project_id, summary FROM evidence.evidence WHERE subject_kind = 'task' AND subject_id = $1 AND method = 'harness_completion'
      ORDER BY created_at DESC LIMIT 1`, [taskId]);
    return r ? { evidenceId: str(r.evidence_id), projectId: str(r.project_id), summary: str(r.summary) } : null;
  }
  testEvidence(t: string, workItemId: string): Promise<TestEvidenceFact[]> {
    return this.db.withTenant(t, async (tx) => (await tx.query<Row>(`SELECT e.evidence_id, e.subject_id, e.method, e.result, e.summary, e.created_at,
        COALESCE(array_agg(b.target_id) FILTER (WHERE b.target_id IS NOT NULL), '{}') AS bound
      FROM evidence.evidence e JOIN work.tasks k ON k.task_id = e.subject_id
      LEFT JOIN evidence.bindings b ON b.evidence_id = e.evidence_id AND b.target_kind = 'acceptance_criterion' AND b.withdrawn_at IS NULL
      WHERE e.subject_kind = 'task' AND k.work_item_id = $1 AND e.method = ANY($2::text[])
      GROUP BY e.evidence_id, e.subject_id, e.method, e.result, e.summary, e.created_at ORDER BY e.created_at, e.evidence_id`, [workItemId, [...TEST_METHODS]])).rows
      .map((r) => ({ evidenceId: str(r.evidence_id), taskId: str(r.subject_id), method: str(r.method), result: str(r.result), summary: str(r.summary).slice(0, 500), boundTo: (r.bound as string[]) ?? [] })));
  }
  release(t: string, releaseId: string): Promise<ReleaseDetailFact | null> {
    if (!releaseId) return Promise.resolve(null);
    return this.db.withTenant(t, async (tx) => {
      const r = (await tx.query<Row>(`SELECT r.*, e.name AS environment FROM deploy.releases r LEFT JOIN deploy.environments e ON e.environment_id = r.target_environment_id
        WHERE r.release_id = $1`, [releaseId])).rows[0];
      if (!r) return null;
      const items = (await tx.query<{ work_item_id: string }>('SELECT work_item_id FROM deploy.release_items WHERE release_id = $1 ORDER BY work_item_id', [releaseId])).rows;
      return { releaseId: str(r.release_id), projectId: str(r.project_id), version: str(r.version), title: str(r.title), notes: str(r.notes), status: str(r.status),
        environment: optStr(r.environment) ?? null, artifacts: json(r.artifacts) ?? [], releasedAt: optIso(r.released_at) ?? null, workItemIds: items.map((i) => i.work_item_id) };
    });
  }
  async incident(t: string, incidentId: string): Promise<IncidentDetailFact | null> {
    if (!incidentId) return null;
    const r = await this.one(t, `SELECT i.*, e.name AS environment FROM monitoring.incidents i LEFT JOIN deploy.environments e ON e.environment_id = i.environment_id WHERE i.incident_id = $1`, [incidentId]);
    return r ? {
      incidentId: str(r.incident_id), projectId: str(r.project_id), title: str(r.title), status: str(r.status), severity: str(r.severity), classification: str(r.classification),
      environment: optStr(r.environment) ?? null, releaseId: optStr(r.release_id) ?? null, resolution: optStr(r.resolution) ?? null, resolvedBy: optStr(r.resolved_by) ?? null,
      resolvedAt: optIso(r.resolved_at) ?? null, rca: json(r.rca) ?? null, aiRca: json(r.ai_rca) ?? null, bugWorkItemId: optStr(r.bug_work_item_id) ?? null,
    } : null;
  }
}

// ------------------------------------------------------------------ cursor (durable: PgStageGateCursor over the in-memory one)
export interface StageGateCursorState { lastSeq: number; lastEventId: string | null; projected: number; lastError: string | null; updatedAt: string | null }
export interface StageGateCursor {
  get(tenantId: string): Promise<StageGateCursorState>;
  save(tenantId: string, c: { lastSeq: number; lastEventId: string | null; projectedDelta: number; lastError: string | null }): Promise<void>;
  pendingTenants(): Promise<string[]>;
}
export interface CursorSource {
  /** Seq of the newest event that already produced a stage-gate version (0 = none). */
  seed(tenantId: string): Promise<number>;
  /** Chain head per tenant (owner role: cross-tenant discovery only). */
  heads(): Promise<Map<string, number>>;
}

export class MemoryStageGateCursor implements StageGateCursor {
  private readonly cursors = new Map<string, StageGateCursorState>();
  constructor(private readonly source?: CursorSource, private readonly backfill = false) {}
  async get(tenantId: string): Promise<StageGateCursorState> {
    let c = this.cursors.get(tenantId);
    if (!c) {
      let lastSeq = this.source ? await this.source.seed(tenantId) : 0;
      if (!lastSeq && this.source && !this.backfill) lastSeq = (await this.source.heads()).get(tenantId) ?? 0; // new tenant / first start: only new events
      c = { lastSeq, lastEventId: null, projected: 0, lastError: null, updatedAt: null };
      this.cursors.set(tenantId, c);
    }
    return { ...c };
  }
  /** Load a persisted state (PgStageGateCursor); never moves an in-memory cursor backwards. */
  restore(tenantId: string, s: StageGateCursorState): void {
    const p = this.cursors.get(tenantId);
    if (!p || s.lastSeq >= p.lastSeq) this.cursors.set(tenantId, s);
  }
  async save(tenantId: string, c: { lastSeq: number; lastEventId: string | null; projectedDelta: number; lastError: string | null }) {
    const p = this.cursors.get(tenantId) ?? { lastSeq: 0, lastEventId: null, projected: 0, lastError: null, updatedAt: null };
    this.cursors.set(tenantId, { lastSeq: Math.max(p.lastSeq, c.lastSeq), lastEventId: c.lastEventId ?? p.lastEventId, projected: p.projected + c.projectedDelta, lastError: c.lastError, updatedAt: new Date().toISOString() });
  }
  async pendingTenants(): Promise<string[]> {
    if (!this.source) return [...this.cursors.keys()];
    const heads = await this.source.heads();
    return [...heads].filter(([t, seq]) => { const c = this.cursors.get(t); return !c || seq > c.lastSeq; }).map(([t]) => t).sort();
  }
}

/**
 * Durable cursor in `knowledge.projection_cursors` (migration 0053) over the in-memory one: a stored row wins over the
 * seed, every save is upserted. If the table does not exist yet (0053 not applied: SQLSTATE 42P01) it degrades to the
 * in-memory cursor instead of stopping the projector.
 */
export class PgStageGateCursor implements StageGateCursor {
  private durable = true;
  private readonly loaded = new Set<string>();
  constructor(private readonly db: Db, private readonly mem: MemoryStageGateCursor, private readonly log?: Pick<pino.Logger, 'warn'>) {}
  private missing(e: unknown): boolean {
    if ((e as { code?: string } | null)?.code !== '42P01') return false;
    if (this.durable) this.log?.warn('knowledge.projection_cursors missing (apply migration 0053); stage-gate cursor kept in memory');
    this.durable = false;
    return true;
  }
  async get(tenantId: string): Promise<StageGateCursorState> {
    if (this.durable && !this.loaded.has(tenantId)) {
      try {
        const row = await this.db.withTenant(tenantId, async (tx) => (await tx.query<{ last_seq: string; last_event_id: string | null; projected: string; last_error: string | null; updated_at: Date | string }>(
          'SELECT last_seq, last_event_id, projected, last_error, updated_at FROM knowledge.projection_cursors WHERE tenant_id = $1', [tenantId])).rows[0]);
        this.loaded.add(tenantId);
        if (row) this.mem.restore(tenantId, { lastSeq: Number(row.last_seq), lastEventId: row.last_event_id, projected: Number(row.projected), lastError: row.last_error, updatedAt: new Date(row.updated_at).toISOString() });
      } catch (e) {
        if (!this.missing(e)) throw e;
      }
    }
    return this.mem.get(tenantId);
  }
  async save(tenantId: string, c: { lastSeq: number; lastEventId: string | null; projectedDelta: number; lastError: string | null }): Promise<void> {
    await this.mem.save(tenantId, c);
    if (!this.durable) return;
    const s = await this.mem.get(tenantId);
    try {
      await this.db.withTenant(tenantId, (tx) => tx.query(`INSERT INTO knowledge.projection_cursors (tenant_id, last_seq, last_event_id, projected, last_error, updated_at)
        VALUES ($1, $2, $3, $4, $5, now())
        ON CONFLICT (tenant_id) DO UPDATE SET last_seq = GREATEST(knowledge.projection_cursors.last_seq, EXCLUDED.last_seq),
          last_event_id = COALESCE(EXCLUDED.last_event_id, knowledge.projection_cursors.last_event_id), projected = EXCLUDED.projected,
          last_error = EXCLUDED.last_error, updated_at = now()`, [tenantId, s.lastSeq, s.lastEventId, s.projected, s.lastError]));
    } catch (e) {
      if (!this.missing(e)) throw e;
    }
  }
  pendingTenants(): Promise<string[]> {
    return this.mem.pendingTenants();
  }
}

export class PgCursorSource implements CursorSource {
  constructor(private readonly db: Db) {}
  seed(tenantId: string): Promise<number> {
    return this.db.withTenant(tenantId, async (tx) => Number((await tx.query<{ seq: string | null }>(`SELECT max(l.seq) AS seq FROM knowledge.item_versions v
      JOIN events.event_log l ON l.event_id = v.source_event WHERE v.created_by = $1`, [STAGE_GATE_ACTOR])).rows[0]?.seq ?? 0));
  }
  heads(): Promise<Map<string, number>> {
    return this.db.system(async (tx) => new Map((await tx.query<{ tenant_id: string; last_seq: string | number }>('SELECT tenant_id, last_seq FROM events.chain_heads')).rows.map((r) => [r.tenant_id, Number(r.last_seq)])));
  }
}

// ------------------------------------------------------------------ projector
export interface StageGateRun { tenantId: string; events: number; projected: number; versions: number; created: number; lastSeq: number; stopped?: string }
export interface StageGateDeps {
  events: Pick<PgEventStore, 'query'>; facts: StageGateFacts; store: Pick<KnowledgeStore, 'applyProjection'>; cursor: StageGateCursor; batchSize?: number;
  log?: Pick<pino.Logger, 'warn' | 'info'>;
}

export class StageGateProjector {
  constructor(private readonly d: StageGateDeps) {}

  async projectTenant(tenantId: string): Promise<StageGateRun> {
    const cur = await this.d.cursor.get(tenantId);
    const events = await this.d.events.query(tenantId, { afterSeq: cur.lastSeq, limit: this.d.batchSize ?? 200 });
    const run: StageGateRun = { tenantId, events: events.length, projected: 0, versions: 0, created: 0, lastSeq: cur.lastSeq };
    let lastEventId: string | null = null;
    for (const e of events) {
      if (isStageGate(e.eventType)) {
        try {
          const w = await projectStageGate(tenantId, e, this.d.facts);
          if (w && w.items.length) {
            const r: ProjectionResult = await this.d.store.applyProjection(tenantId, w);
            run.projected++;
            run.created += r.items.filter((x) => x.outcome === 'created').length;
            run.versions += r.items.filter((x) => x.outcome === 'created' || x.outcome === 'versioned').length;
          }
        } catch (err) {
          run.stopped = `${e.eventType} ${e.eventId}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 2000);
          break; // database failure: keep the cursor before this event, retry next tick
        }
      }
      run.lastSeq = e.seq;
      lastEventId = e.eventId;
    }
    if (run.lastSeq > cur.lastSeq || run.stopped) await this.d.cursor.save(tenantId, { lastSeq: run.lastSeq, lastEventId, projectedDelta: run.projected, lastError: run.stopped ?? null });
    return run;
  }

  async sweep(): Promise<{ tenants: number; failed: string[]; runs: StageGateRun[] }> {
    const tenants = await this.d.cursor.pendingTenants();
    const failed: string[] = []; const runs: StageGateRun[] = [];
    for (const t of tenants) {
      try {
        const r = await this.projectTenant(t);
        runs.push(r);
        if (r.stopped) failed.push(t);
      } catch (e) {
        failed.push(t);
        this.d.log?.warn({ tenantId: t, err: e instanceof Error ? e.message : String(e) }, 'knowledge stage-gate projection failed for tenant');
      }
    }
    return { tenants: tenants.length, failed, runs };
  }
}

/** Fixed-interval loop (one sweep at a time, failures logged, stopped on shutdown). */
export class StageGateLoop {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private stopped = true;
  constructor(private readonly projector: Pick<StageGateProjector, 'sweep'>, private readonly intervalMs: number, private readonly log?: Pick<pino.Logger, 'warn' | 'info'>) {}
  start() {
    if (!this.stopped || this.intervalMs <= 0) return;
    this.stopped = false;
    const run = () => {
      if (this.stopped) return;
      this.running = this.projector.sweep().then((r) => {
        const versions = r.runs.reduce((n, x) => n + x.versions, 0);
        if (versions) this.log?.info({ tenants: r.tenants, versions }, 'knowledge stage-gate projection');
        if (r.failed.length) this.log?.warn({ failed: r.failed, stops: r.runs.filter((x) => x.stopped).map((x) => x.stopped) }, 'knowledge stage-gate stopped for some tenants (retried next tick)');
      }).catch((e) => this.log?.warn({ err: e instanceof Error ? e.message : String(e) }, 'knowledge stage-gate sweep failed')).finally(() => {
        this.running = undefined;
        if (!this.stopped) this.timer = setTimeout(run, this.intervalMs);
      });
    };
    this.timer = setTimeout(run, this.intervalMs);
  }
  async stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); await this.running; }
}

