import { describe, expect, it } from 'vitest';
import type { StoredEvent } from '../src/events/chain.js';
import { FakeKnowledgeGraph, batchPayload } from '../src/traceability/knowledge.client.js';
import {
  designOf, isProjected, normalizeRequirementKind, parseRequirements, projectEvent, workItemBatch,
  type ApprovalFact, type EvidenceFact, type IncidentFact, type ReleaseFact, type TaskFact, type TraceFacts, type WorkItemFact,
} from '../src/traceability/projection.js';
import { InMemoryCursorStore, InMemorySpecRequirementsStore } from '../src/traceability/store.js';
import { TraceabilityProjector, TraceabilityService } from '../src/traceability/traceability.service.js';

const T = 't_trace';
let seq = 0;
const ev = (eventType: string, payload: Record<string, unknown> = {}, extra: Partial<StoredEvent> = {}): StoredEvent => ({
  seq: ++seq, eventId: `evt_${seq}`, tenantId: T, eventType, eventVersion: 1, actor: 'system', occurredAt: new Date().toISOString(), correlationId: 'c',
  payload, schemaRef: '', prevHash: '', entryHash: '', ...extra,
}) as StoredEvent;

class Facts implements TraceFacts {
  projects = new Map<string, { projectId: string; name: string; status: string }>();
  workItems = new Map<string, WorkItemFact>();
  tasks = new Map<string, TaskFact>();
  evidences = new Map<string, EvidenceFact>();
  approvals = new Map<string, ApprovalFact>();
  releases = new Map<string, ReleaseFact>();
  incidents = new Map<string, IncidentFact>();
  signals = new Map<string, number>();
  async project(_t: string, id: string) { return this.projects.get(id) ?? null; }
  async workItem(_t: string, id: string) { return this.workItems.get(id) ?? null; }
  async task(_t: string, id: string) { return this.tasks.get(id) ?? null; }
  async evidence(_t: string, id: string) { return this.evidences.get(id) ?? null; }
  async approval(_t: string, id: string) { return this.approvals.get(id) ?? null; }
  async specVersion() { return null; }
  async release(_t: string, id: string) { return this.releases.get(id) ?? null; }
  async incident(_t: string, id: string) { return this.incidents.get(id) ?? null; }
  async releaseSignals(_t: string, ids: string[]) { return new Map(ids.map((i) => [i, this.signals.get(i) ?? 0] as const)); }
}

const story = (id: string, over: Partial<WorkItemFact> = {}): WorkItemFact => ({
  workItemId: id, projectId: 'p1', title: `story ${id}`, kind: 'feature', level: 'story', status: 'intake', riskTier: 'T2', parentWorkItemId: null, priority: null, dependsOn: [], ...over,
});

const specPackage = {
  spec_id: 'spec_1', spec_version: 2, goal: 'pay',
  acceptance: [{ id: 'AC-1', statement: 'card is charged' }, { id: 'AC-2', statement: 'receipt sent' }],
  requirements: [
    { id: 'BR-1', kind: 'business', text: 'customers pay online', priority: 'must' },
    { id: 'FR-1', kind: 'functional', text: 'card payment', acceptance_refs: ['AC-1', 'AC-2'] },
    { id: 'NFR-1', kind: 'nfr', text: 'p95 < 300 ms' },
    { id: '', kind: 'functional', text: 'dropped: no id' },
    { id: 'X-1', kind: 'weird', text: 'dropped: unknown kind' },
  ],
};

describe('traceability projection (events → KG batches)', () => {
  it('projects the backlog hierarchy with containment, dependencies and retained edges', async () => {
    const f = new Facts();
    f.workItems.set('S1', story('S1', { parentWorkItemId: 'F1', dependsOn: ['S0'], status: 'in_progress' }));
    const { batch } = await projectEvent(T, ev('work_item.backlog_updated', {}, { workItemId: 'S1', projectId: 'p1' }), f);
    expect(batch!.projectId).toBe('p1');
    const wi = batch!.nodes.find((n) => n.kind === 'work_item')!;
    expect(wi).toMatchObject({ identity: { ref: 'S1' }, state: 'in_progress', props: { level: 'story', riskTier: 'T2', status: 'in_progress' } });
    expect(batch!.edges).toEqual([
      { from: { kind: 'work_item', identity: { ref: 'F1' } }, to: { kind: 'work_item', identity: { ref: 'S1' } }, rel: 'CONTAINS' },
      { from: { kind: 'work_item', identity: { ref: 'S1' } }, to: { kind: 'work_item', identity: { ref: 'S0' } }, rel: 'DEPENDS_ON' },
    ]);
    expect(batch!.retain.map((r) => `${r.rel}:${r.direction}`)).toEqual(['CONTAINS:in', 'DEPENDS_ON:out']);
    // a root item hangs under its project
    expect(workItemBatch(story('E1', { level: 'epic' })).edges[0]).toMatchObject({ from: { kind: 'project', identity: { ref: 'p1' } }, rel: 'CONTAINS' });
  });

  it('turns a spec approval package into typed requirements, AC links and anchors', async () => {
    const f = new Facts();
    f.workItems.set('S1', story('S1'));
    f.approvals.set('ap_1', { approvalId: 'ap_1', workItemId: 'S1', action: 'spec:S1', decision: 'approved', approver: 'user:ana', decidedAt: '2026-01-01T00:00:00.000Z', details: specPackage });
    const out = await projectEvent(T, ev('approval.decided', { approvalId: 'ap_1', action: 'spec:S1', decision: 'approved' }), f);
    expect(out.requirements).toMatchObject({ workItemId: 'S1', specId: 'spec_1', specVersion: 2, status: 'approved', decidedBy: 'user:ana' });
    expect(out.requirements!.items.map((r) => `${r.requirementId}:${r.kind}`)).toEqual(['BR-1:business', 'FR-1:functional', 'NFR-1:non_functional']);
    const b = out.batch!;
    const reqs = b.nodes.filter((n) => n.kind === 'requirement');
    expect(reqs.map((n) => n.identity.acId).sort()).toEqual(['AC-1', 'AC-2', 'BR-1', 'FR-1', 'NFR-1']);
    expect(reqs.every((n) => n.state === 'approved')).toBe(true);
    expect(b.nodes.find((n) => n.kind === 'spec')!.identity).toEqual({ specId: 'spec_1', version: '2' }); // identity attrs are strings
    expect(b.edges.filter((e) => e.rel === 'SATISFIES').map((e) => `${e.from.identity.acId}->${e.to.identity.acId}`)).toEqual(['AC-1->FR-1', 'AC-2->FR-1']);
    expect(b.anchors.filter((a) => a.relation === 'implements')).toHaveLength(5);
    // still pending: requirements are proposed and the graph nodes keep their initial (draft) state
    f.approvals.set('ap_2', { ...f.approvals.get('ap_1')!, approvalId: 'ap_2', decision: null, approver: null, decidedAt: null });
    const req = await projectEvent(T, ev('approval.requested', { approvalId: 'ap_2', action: 'spec:S1' }), f);
    expect(req.requirements!.status).toBe('proposed');
    expect(req.batch!.nodes.filter((n) => n.kind === 'requirement').every((n) => n.state === undefined)).toBe(true);
    // other approvals are not part of the chain
    expect(await projectEvent(T, ev('approval.decided', { approvalId: 'ap_1', action: 'deploy:prod' }), f)).toEqual({});
  });

  it('projects design artifacts and test results of tasks, and binds tests to acceptance criteria', async () => {
    const f = new Facts();
    f.tasks.set('T-arch', { taskId: 'T-arch', workItemId: 'S1', title: 'design', role: 'architect', status: 'completed' });
    f.tasks.set('T-qa', { taskId: 'T-qa', workItemId: 'S1', title: 'tests', role: 'qa', status: 'running' });
    f.evidences.set('ev_d', { evidenceId: 'ev_d', projectId: 'p1', subjectKind: 'task', subjectId: 'T-arch', method: 'harness_completion', result: 'passed',
      summary: JSON.stringify({ summary: 'done', output_schema: 'design-note@1', design_artifact: { interface_contract: 'POST /pay', modules: ['pay'] } }) });
    f.evidences.set('ev_t', { evidenceId: 'ev_t', projectId: 'p1', subjectKind: 'task', subjectId: 'T-qa', method: 'unit_test', result: 'failed', summary: '' });
    const d = (await projectEvent(T, ev('evidence.created', { evidenceId: 'ev_d' }), f)).batch!;
    expect(d.nodes.find((n) => n.kind === 'design')).toMatchObject({ identity: { ref: 'ev_d' }, props: { schema: 'design-note@1', role: 'architect', summary: 'POST /pay' } });
    expect(d.edges.map((e) => `${e.from.kind}-${e.rel}->${e.to.kind}`)).toEqual(['work_item-SPAWNS->task', 'task-YIELDS->design', 'design-DERIVED_FROM->work_item']);
    const t = (await projectEvent(T, ev('evidence.created', { evidenceId: 'ev_t' }), f)).batch!;
    expect(t.nodes.find((n) => n.kind === 'test_run')).toMatchObject({ state: 'failed', props: { method: 'unit_test' } });
    expect(t.nodes.find((n) => n.kind === 'task')).toMatchObject({ state: 'running', props: { role: 'qa' } });
    const bound = (await projectEvent(T, ev('evidence.bound', { evidenceId: 'ev_t', targetKind: 'acceptance_criterion', targetId: 'spec_1:AC-1' }), f)).batch!;
    expect(bound.anchors).toEqual([{ evidence: { kind: 'test_run', identity: { ref: 'ev_t' } }, knowledge: { kind: 'requirement', identity: { specId: 'spec_1', acId: 'AC-1' } }, relation: 'tests' }]);
    // non-design completions and non-test evidence are not projected
    f.evidences.set('ev_c', { ...f.evidences.get('ev_d')!, evidenceId: 'ev_c', summary: '{"summary":"x"}' });
    expect(await projectEvent(T, ev('evidence.created', { evidenceId: 'ev_c' }), f)).toEqual({});
  });

  it('links releases, incidents and the bug filed from an incident (feedback)', async () => {
    const f = new Facts();
    f.releases.set('rel_1', { releaseId: 'rel_1', projectId: 'p1', version: '1.2.0', title: 'R', status: 'released', environment: 'prod', workItemIds: ['S1', 'S2'] });
    f.incidents.set('inc_1', { incidentId: 'inc_1', projectId: 'p1', title: '5xx', status: 'acknowledged', severity: 'sev2', classification: 'error_rate', environment: 'prod', releaseId: 'rel_1', bugWorkItemId: 'B1', suspectedWorkItemIds: ['S1'] });
    f.workItems.set('B1', story('B1', { kind: 'incident', title: 'Fix 5xx' }));
    const r = (await projectEvent(T, ev('release.status_changed', { releaseId: 'rel_1', to: 'released' }), f)).batch!;
    expect(r.nodes[0]).toMatchObject({ kind: 'release', identity: { name: 'p1', version: '1.2.0' }, state: 'deployed' });
    expect(r.edges.map((e) => e.from.identity.ref)).toEqual(['S1', 'S2']);
    expect(r.anchors[0]).toMatchObject({ knowledge: { kind: 'environment', identity: { name: 'p1/prod' } }, relation: 'deploys' });
    const i = (await projectEvent(T, ev('incident.bug_created', { incidentId: 'inc_1', workItemId: 'B1' }), f)).batch!;
    expect(i.nodes.find((n) => n.kind === 'incident')).toMatchObject({ state: 'open', props: { severity: 'sev2', status: 'acknowledged' } });
    expect(i.edges.some((e) => e.rel === 'AFFECTS' && e.to.kind === 'release')).toBe(true);
    expect(i.edges.some((e) => e.rel === 'DERIVED_FROM' && e.from.identity.ref === 'B1' && e.to.kind === 'incident')).toBe(true);
    expect(i.anchors.some((a) => a.relation === 'affects')).toBe(true);
  });

  it('parses requirement kinds, design schemas and the projected event set', () => {
    expect(normalizeRequirementKind('NFR')).toBe('non_functional');
    expect(normalizeRequirementKind('', 'BR-3')).toBe('business');
    expect(normalizeRequirementKind('other')).toBeNull();
    expect(parseRequirements(specPackage.requirements)).toHaveLength(3);
    expect(designOf('{"output_schema":"ui-spec@1","design_artifact":{"screens":[{"id":"s","acceptance_refs":["AC-2"]}],"user_flows":["checkout"]}}')).toEqual({ schema: 'ui-spec@1', acceptanceRefs: ['AC-2'], excerpt: 'checkout' });
    expect(designOf('{"output_schema":"data-model@1","design_artifact":{"entit')).toMatchObject({ schema: 'data-model@1' }); // truncated summary
    expect(designOf('{"output_schema":"completion-claim@1"}')).toBeNull();
    expect(isProjected('incident.opened') && isProjected('evidence.bound') && !isProjected('policy.decided')).toBe(true);
    const p = batchPayload(T, workItemBatch(story('S1')));
    expect(p).toMatchObject({ mode: 'projection', project_id: 'p1', scope: { tenant_id: T } });
  });
});

describe('traceability projector', () => {
  const setup = () => {
    const f = new Facts();
    f.workItems.set('S1', story('S1'));
    f.approvals.set('ap_1', { approvalId: 'ap_1', workItemId: 'S1', action: 'spec:S1', decision: 'approved', approver: 'user:ana', decidedAt: null, details: specPackage });
    const log: StoredEvent[] = [ev('work_item.created', {}, { workItemId: 'S1' }), ev('policy.decided'), ev('approval.decided', { approvalId: 'ap_1', action: 'spec:S1' }), ev('work_item.state_changed', {}, { workItemId: 'S1' })];
    const events = { query: async (_t: string, q: { afterSeq?: number; limit?: number }) => log.filter((e) => e.seq > (q.afterSeq ?? 0)).slice(0, q.limit ?? 1000) };
    const cursors = new InMemoryCursorStore();
    cursors.heads.set(T, log[log.length - 1]!.seq);
    const requirements = new InMemorySpecRequirementsStore();
    const knowledge = new FakeKnowledgeGraph();
    return { f, log, events, cursors, requirements, knowledge };
  };

  it('projects in order, persists requirements, advances the cursor and is idempotent on re-run', async () => {
    const s = setup();
    const p = new TraceabilityProjector({ events: s.events, facts: s.f, requirements: s.requirements, cursors: s.cursors, knowledge: s.knowledge });
    const sweep = await p.sweep();
    expect(sweep).toMatchObject({ tenants: 1, failed: [] });
    expect(sweep.runs[0]).toMatchObject({ events: 4, projected: 3, requirements: 3, lastSeq: s.log[3]!.seq });
    expect(s.knowledge.batches).toHaveLength(3);
    expect((await s.requirements.list(T, 'S1')).map((r) => `${r.requirementId}:${r.status}`)).toEqual(['BR-1:approved', 'FR-1:approved', 'NFR-1:approved']);
    expect(await s.cursors.pendingTenants()).toEqual([]);
    const again = await p.projectTenant(T);
    expect(again).toMatchObject({ events: 0, projected: 0 });
    expect(s.knowledge.batches).toHaveLength(3);
  });

  it('stops before a transport failure (retried next tick) and skips batches the graph rejects', async () => {
    const s = setup();
    s.knowledge.failWith = new Error('UNAVAILABLE');
    const p = new TraceabilityProjector({ events: s.events, facts: s.f, requirements: s.requirements, cursors: s.cursors, knowledge: s.knowledge });
    const r1 = await p.projectTenant(T);
    expect(r1.stopped).toContain('UNAVAILABLE');
    expect((await s.cursors.get(T)).lastSeq).toBe(0); // nothing applied: the first event is retried
    s.knowledge.failWith = undefined;
    s.knowledge.reject = { ok: false, code: 'ERROR_CODE_BAD_INPUT', message: 'nope' };
    const r2 = await p.projectTenant(T);
    expect(r2).toMatchObject({ skipped: 3, projected: 0, lastSeq: s.log[3]!.seq });
    expect((await s.cursors.get(T)).lastError).toContain('ERROR_CODE_BAD_INPUT');
  });

  it('without a knowledge service still persists requirements and advances', async () => {
    const s = setup();
    const p = new TraceabilityProjector({ events: s.events, facts: s.f, requirements: s.requirements, cursors: s.cursors });
    const r = await p.projectTenant(T);
    expect(r).toMatchObject({ projected: 0, requirements: 3, lastSeq: s.log[3]!.seq });
  });
});

describe('traceability service', () => {
  const chain = (releaseState: string, incidents: unknown[] = []) => ({
    root: { kind: 'work_item', ref: 'S1' }, items: [{ workItemId: 'S1', releases: [{ releaseId: 'rel_1', state: releaseState, incidents }], gaps: [] }],
    gaps: [{ code: 'requirement_without_test', severity: 'warning', message: 'x', nodeKind: 'requirement', ref: 'NFR-1', workItemId: 'S1' }], summary: { gaps: 1 },
  });
  const svc = (f: Facts, knowledge?: FakeKnowledgeGraph) => new TraceabilityService({ facts: f, requirements: new InMemorySpecRequirementsStore(), cursors: new InMemoryCursorStore(), knowledge });

  it('adds the release-without-monitoring-signal gap from platform signals', async () => {
    const f = new Facts();
    f.workItems.set('S1', story('S1'));
    const k = new FakeKnowledgeGraph();
    k.traces.set('work_item:S1', chain('deployed'));
    const out = await svc(f, k).trace(T, 'S1') as { gaps: Array<{ code: string }>; summary: { gaps: number; gapsBySeverity: Record<string, number> }; items: Array<{ releases: Array<{ monitoringSignals: number }> }> };
    expect(out.gaps.map((g) => g.code)).toEqual(['requirement_without_test', 'release_without_monitoring_signal']);
    expect(out.summary).toMatchObject({ gaps: 2, gapsBySeverity: { warning: 2 } });
    expect(out.items[0]!.releases[0]!.monitoringSignals).toBe(0);
    f.signals.set('rel_1', 4);
    const ok = await svc(f, k).trace(T, 'S1') as { gaps: Array<{ code: string }> };
    expect(ok.gaps.map((g) => g.code)).toEqual(['requirement_without_test']);
  });

  it('answers degraded (not projected / knowledge down) and 404s unknown ids', async () => {
    const f = new Facts();
    f.projects.set('p1', { projectId: 'p1', name: 'Shop', status: 'active' });
    const k = new FakeKnowledgeGraph();
    const np = await svc(f, k).trace(T, 'p1') as { degraded: string; root: { kind: string; title: string } };
    expect(np).toMatchObject({ degraded: 'not_projected', root: { kind: 'project', title: 'Shop' } });
    expect(await svc(f).trace(T, 'p1')).toMatchObject({ degraded: 'knowledge_unavailable' });
    k.failWith = new Error('connect ECONNREFUSED');
    expect(await svc(f, k).trace(T, 'p1')).toMatchObject({ degraded: 'knowledge_unavailable' });
    await expect(svc(f, k).trace(T, 'nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
