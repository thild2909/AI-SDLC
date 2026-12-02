/** Knowledge Infrastructure (0050): service rules + stage-gate projector over the in-memory store (no DB). */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Caller } from '../src/api/facade.js';
import { isPlatformError } from '../src/common/errors.js';
import { FilesystemBlobStore } from '../src/evidence/blob.js';
import type { StoredEvent } from '../src/events/chain.js';
import { FakeKnowledgeAi, KnowledgeAiError } from '../src/knowledge/ai.client.js';
import { loadKnowledgeConfig } from '../src/knowledge/config.js';
import { KnowledgeService } from '../src/knowledge/knowledge.service.js';
import { canApproveKnowledge, CreateItemInput, renderBody } from '../src/knowledge/model.js';
import {
  MemoryStageGateCursor, projectStageGate, StageGateProjector, STAGE_GATE_ACTOR, type StageGateFacts,
} from '../src/knowledge/stage-gate.js';
import { effectiveAccess, InMemoryKnowledgeStore } from '../src/knowledge/store.js';
import type { WorkItemFact } from '../src/traceability/projection.js';

const T = 'tenant-k';
const human = (roles: string[], id = 'ann'): Caller => ({ tenantId: T, principal: { id, kind: 'human', roles }, roles });
const agent: Caller = { tenantId: T, principal: { id: 'dev-1', kind: 'agent', roles: ['admin'] }, roles: ['admin'] };
const service: Caller = { tenantId: T, principal: { id: 'svc', kind: 'service', roles: ['admin'] }, roles: ['admin'] };

function world(ai = new FakeKnowledgeAi()) {
  const store = new InMemoryKnowledgeStore();
  const blobs = new FilesystemBlobStore(mkdtempSync(join(tmpdir(), 'msn-kn-')));
  const svc = new KnowledgeService({ store, blobs, ai, maxUploadBytes: 1024 });
  return { store, blobs, ai, svc };
}
const prd = (over: Record<string, unknown> = {}) => CreateItemInput.parse({ kb: 'project', projectId: 'p1', itemType: 'prd', itemKey: 'PRD', title: 'Checkout PRD', content: { goal: 'pay' }, ...over });
async function expectCode(p: Promise<unknown>, code: string) {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(isPlatformError(e) ? e.code : e).toBe(code);
}

describe('knowledge rules', () => {
  it('approval requires a human with lead / approver / admin', () => {
    expect(canApproveKnowledge(agent.principal, agent.roles).ok).toBe(false);
    expect(canApproveKnowledge(service.principal, service.roles).ok).toBe(false);
    expect(canApproveKnowledge(human(['member']).principal, ['member']).ok).toBe(false);
    expect(canApproveKnowledge(human(['viewer']).principal, ['viewer']).ok).toBe(false);
    for (const r of ['lead', 'approver', 'admin']) expect(canApproveKnowledge(human([r]).principal, [r]).ok).toBe(true);
  });

  it('validates kb / project pairing and the default domain', () => {
    expect(CreateItemInput.safeParse({ kb: 'organization', projectId: 'p1', itemType: 'prd', itemKey: 'x', title: 'x' }).success).toBe(false);
    expect(CreateItemInput.safeParse({ kb: 'project', itemType: 'prd', itemKey: 'x', title: 'x' }).success).toBe(false);
    expect(CreateItemInput.safeParse({ kb: 'project', projectId: 'p', itemType: 'document', itemKey: 'x', title: 'x' }).success).toBe(false);
    expect(CreateItemInput.safeParse({ kb: 'project', projectId: 'p', itemType: 'document', sdlcDomain: 'data', itemKey: 'x', title: 'x' }).success).toBe(true);
  });

  it('renders a bounded retrieval body from the JSON content', () => {
    expect(renderBody('T', { goal: 'pay', ac: [{ id: 'AC-1' }], n: 3, empty: '' })).toBe('T\ngoal: pay\nac[0].id: AC-1\nn: 3');
  });

  it('a tenant override of a role replaces the platform default of that role', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const rows = [
      { tenantId: 'global_msn', role: 'qa', domainId: 'testing' as const, access: 'write' as const, updatedBy: 'system', updatedAt: at },
      { tenantId: 'global_msn', role: 'qa', domainId: 'codebase' as const, access: 'read' as const, updatedBy: 'system', updatedAt: at },
      { tenantId: 'global_msn', role: 'devops', domainId: 'devops' as const, access: 'write' as const, updatedBy: 'system', updatedAt: at },
      { tenantId: T, role: 'qa', domainId: 'testing' as const, access: 'read' as const, updatedBy: 'user:ann', updatedAt: at },
    ];
    expect(effectiveAccess(T, rows).map((r) => `${r.role}:${r.domainId}:${r.access}:${r.source}`)).toEqual(['devops:devops:write:default', 'qa:testing:read:tenant']);
  });

  it('knowledge config: stage gate on in local/dev, off elsewhere unless the flag says so', () => {
    expect(loadKnowledgeConfig('local', {}).stageGate).toBe(true);
    expect(loadKnowledgeConfig('dev', {}).aiUrl).toBe('http://localhost:8090');
    expect(loadKnowledgeConfig('prod', {})).toMatchObject({ stageGate: false, aiUrl: null });
    expect(loadKnowledgeConfig('staging', { MSN_KNOWLEDGE_STAGE_GATE: 'true' }).stageGate).toBe(true);
    expect(loadKnowledgeConfig('local', { MSN_KNOWLEDGE_STAGE_GATE: '0' }).stageGate).toBe(false);
  });
});

describe('KnowledgeService', () => {
  it('versions are append-only; an approved version stays approved while a new one is proposed', async () => {
    const { svc, store } = world();
    const it0 = await svc.createItem(human(['member']), prd());
    expect(it0).toMatchObject({ status: 'draft', currentVersion: 1, sdlcDomain: 'requirement', createdBy: 'user:ann' });
    await expectCode(svc.createItem(human(['member']), prd()), 'CONFLICT'); // unique key
    const ok = await svc.approve(human(['approver'], 'bob'), it0.itemId);
    expect(ok).toMatchObject({ status: 'approved', approvedVersion: 1, approvedBy: 'user:bob' });
    await expectCode(svc.approve(human(['lead'], 'bob'), it0.itemId), 'CONFLICT'); // already approved
    const v2 = await svc.addVersion(human(['member']), it0.itemId, { content: { goal: 'pay by card' }, changeNote: 'card', expectedVersion: 1, status: 'proposed' });
    expect(v2.item).toMatchObject({ status: 'proposed', currentVersion: 2, approvedVersion: 1 });
    await expectCode(svc.addVersion(human(['member']), it0.itemId, { content: {}, changeNote: '', expectedVersion: 1, status: 'proposed' }), 'CONFLICT');
    expect((await store.versions(T, it0.itemId)).map((v) => v.version)).toEqual([2, 1]);
    const detail = await svc.getItem(human(['viewer']), it0.itemId);
    expect(detail.versions[1]!.content).toEqual({ goal: 'pay' });
  });

  it('never lets an agent or a service principal approve, nor a member', async () => {
    const { svc } = world();
    const it0 = await svc.createItem(human(['member']), prd());
    await expectCode(svc.approve(agent, it0.itemId), 'PERMISSION_DENIED');
    await expectCode(svc.approve(service, it0.itemId), 'PERMISSION_DENIED');
    await expectCode(svc.approve(human(['member']), it0.itemId), 'PERMISSION_DENIED');
    await expectCode(svc.approve(human(['admin']), it0.itemId, 5), 'BAD_INPUT');
  });

  it('tenant-wide knowledge bases need lead / admin; retire needs lead / admin and blocks new versions', async () => {
    const { svc } = world();
    const org = CreateItemInput.parse({ kb: 'organization', itemType: 'coding_standard', itemKey: 'TS', title: 'TS style', content: { rule: 'strict' } });
    await expectCode(svc.createItem(human(['member']), org), 'PERMISSION_DENIED');
    const it0 = await svc.createItem(human(['lead']), org);
    expect(it0).toMatchObject({ kb: 'organization', projectId: null, sdlcDomain: 'technical' });
    await expectCode(svc.retire(human(['member']), it0.itemId, 'old'), 'PERMISSION_DENIED');
    expect((await svc.retire(human(['lead']), it0.itemId, 'old')).status).toBe('retired');
    await expectCode(svc.addVersion(human(['lead']), it0.itemId, { content: {}, changeNote: '', status: 'proposed' }), 'CONFLICT');
    await expectCode(svc.approve(human(['lead']), it0.itemId), 'CONFLICT');
  });

  it('access matrix edits need admin', async () => {
    const { svc } = world();
    await expectCode(svc.setAccess(human(['lead']), { role: 'qa', entries: [] }), 'PERMISSION_DENIED');
    const r = await svc.setAccess(human(['admin']), { role: 'qa', entries: [{ domainId: 'testing', access: 'write' }] });
    expect(r.rows).toMatchObject([{ role: 'qa', domainId: 'testing', access: 'write', source: 'tenant', updatedBy: 'user:ann' }]);
    expect((await svc.accessMatrix(human(['viewer']))).overridden).toEqual(['qa']);
  });

  it('upload: stores the bytes, then marks the source indexed from the AI answer', async () => {
    const { svc, blobs, ai } = world();
    const r = await svc.uploadSource(human(['member']), { title: 'Spec', kb: 'project', sdlcDomain: 'requirement', projectId: 'p1', contentType: 'text/markdown', contentBase64: Buffer.from('# Hello').toString('base64'), accessRoles: [] });
    expect(r.ingested).toBe(true);
    expect(r.source).toMatchObject({ status: 'indexed', extractor: 'fake', chunkCount: 1, bytes: 7 });
    expect(await blobs.has(T, r.source.blobSha256!)).toBe(true);
    expect(ai.calls[0]).toMatchObject({ tenantId: T, req: { sourceId: r.source.sourceId, kb: 'project', sdlcDomain: 'requirement', projectId: 'p1', contentType: 'text/markdown' } });
  });

  it('upload: an unreachable AI service marks the source failed with the error (never silently succeeds)', async () => {
    const ai = new FakeKnowledgeAi();
    ai.fail = new KnowledgeAiError('AI service unreachable: ECONNREFUSED', null);
    const { svc, store } = world(ai);
    const r = await svc.uploadSource(human(['member']), { title: 'Spec', kb: 'project', sdlcDomain: 'requirement', projectId: 'p1', contentType: 'text/plain', contentBase64: Buffer.from('hi').toString('base64'), accessRoles: [] });
    expect(r.ingested).toBe(false);
    expect(r.source).toMatchObject({ status: 'failed', error: 'AI service unreachable: ECONNREFUSED' });
    expect((await store.listSources(T, { limit: 10 }))[0]).toMatchObject({ status: 'failed' });
    ai.fail = null; ai.result = { status: 'failed', error: 'no text extracted' };
    expect((await svc.uploadSource(human(['member']), { title: 'Scan', kb: 'project', sdlcDomain: 'requirement', projectId: 'p1', contentType: 'application/pdf', contentBase64: Buffer.from('%PDF').toString('base64'), accessRoles: [] })).source)
      .toMatchObject({ status: 'failed', error: 'no text extracted' });
  });

  it('upload rejects unsupported types, oversized and empty documents', async () => {
    const { svc } = world();
    const base = { title: 'x', kb: 'project' as const, sdlcDomain: 'data' as const, projectId: 'p1', accessRoles: [] };
    await expectCode(svc.uploadSource(human(['member']), { ...base, contentType: 'application/x-msdownload', contentBase64: 'AAAA' }), 'BAD_INPUT');
    await expectCode(svc.uploadSource(human(['member']), { ...base, contentType: 'text/plain', contentBase64: Buffer.alloc(2048, 65).toString('base64') }), 'BAD_INPUT');
    await expectCode(svc.uploadSource(human(['member']), { ...base, kb: 'organization', projectId: undefined as unknown as string, contentType: 'text/plain', contentBase64: 'QQ==' } as never), 'PERMISSION_DENIED');
  });

  it('relations: add is idempotent; traverse walks the chain cycle-safely', async () => {
    const { svc } = world();
    await svc.addRelation(human(['member']), { fromRef: 'wi:epic', toRef: 'wi:feat', relation: 'decomposed_into' });
    expect((await svc.addRelation(human(['member']), { fromRef: 'wi:epic', toRef: 'wi:feat', relation: 'decomposed_into' })).added).toBe(false);
    await svc.addRelation(human(['member']), { fromRef: 'wi:feat', toRef: 'wi:story', relation: 'decomposed_into' });
    await svc.addRelation(human(['member']), { fromRef: 'wi:story', toRef: 'wi:epic', relation: 'references' }); // cycle
    const r = await svc.traverse(human(['viewer']), { ref: 'wi:epic', direction: 'out', maxDepth: 5, limit: 100 });
    expect(r.edges.map((e) => `${e.fromRef}>${e.toRef}@${e.depth}`)).toEqual(['wi:epic>wi:feat@1', 'wi:feat>wi:story@2']); // the edge back to a visited node is not followed
    expect((await svc.traverse(human(['viewer']), { ref: 'wi:epic', direction: 'out', relations: ['decomposed_into'], maxDepth: 1, limit: 100 })).edges).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ stage gate
const wiFact = (id: string, parent: string | null, level = 'story'): WorkItemFact => ({ workItemId: id, projectId: 'p1', title: `Item ${id}`, kind: 'feature', level, status: 'specified', riskTier: 'T1', parentWorkItemId: parent, priority: null, dependsOn: [] });

function facts(over: Partial<StageGateFacts> = {}): StageGateFacts {
  const wis: Record<string, WorkItemFact> = { epic: wiFact('epic', null, 'epic'), feat: wiFact('feat', 'epic', 'feature'), story: wiFact('story', 'feat') };
  return {
    workItem: async (_t, id) => wis[id] ?? null,
    approval: async (_t, id) => (id === 'ap_qa' ? { approvalId: 'ap_qa', workItemId: 'story', action: 'qa_signoff:story', decision: 'approved', approver: 'user:qa', decidedAt: '2026-01-01T00:00:00.000Z', details: {} }
      : id === 'ap_design' ? { approvalId: 'ap_design', workItemId: 'story', action: 'design_review:t1', decision: 'approved', approver: 'user:lead', decidedAt: null, details: {} } : null),
    task: async (_t, id) => (id === 't1' ? { taskId: 't1', workItemId: 'story', title: 'Design', role: 'designer', status: 'completed' } : null),
    spec: async (_t, specId, version) => (specId === 'spec_1' ? { specId, version, workItemId: 'story', status: 'approved', approvedBy: 'user:bob', approvedAt: null, body: { goal: `goal v${version}`, acceptanceCriteria: [{ acId: 'AC-1', statement: 'card charged' }] } } : null),
    latestApprovedSpec: async () => ({ specId: 'spec_1', version: 2, workItemId: 'story', status: 'approved', approvedBy: null, approvedAt: null, body: { acceptanceCriteria: [{ acId: 'AC-1', statement: 'card charged' }, { acId: 'AC-2', statement: 'receipt sent' }] } }),
    adr: async (_t, id) => (id === 'adr_1' ? { adrId: 'adr_1', projectId: 'p1', number: 7, title: 'Use Postgres', status: 'accepted', context: 'c', decision: 'Postgres for everything', consequences: 'x', options: [], supersedesAdrId: 'adr_0', documentId: null, contentHash: 'h', decidedBy: 'user:lead', decidedAt: null } : null),
    archVersion: async () => null,
    designEvidence: async () => ({ evidenceId: 'ev_d', projectId: 'p1', summary: JSON.stringify({ output_schema: 'ui-spec@1', design_artifact: { user_flows: ['pay'], screens: [{ name: 'Pay', acceptance_refs: ['AC-1'] }] } }) }),
    testEvidence: async () => [{ evidenceId: 'ev_t1', taskId: 't2', method: 'unit_test', result: 'passed', summary: 'ok', boundTo: ['spec_1:AC-1'] }, { evidenceId: 'ev_x', taskId: 't2', method: 'harness_completion', result: 'passed', summary: '', boundTo: [] }],
    release: async (_t, id) => (id === 'rel_1' ? { releaseId: 'rel_1', projectId: 'p1', version: '1.2.0', title: 'Spring', notes: 'n', status: 'released', environment: 'prod', artifacts: [], releasedAt: null, workItemIds: ['story'] } : null),
    incident: async (_t, id) => (id === 'inc_1' ? { incidentId: 'inc_1', projectId: 'p1', title: '5xx spike', status: 'resolved', severity: 'sev2', classification: 'regression', environment: 'prod', releaseId: 'rel_1', resolution: 'rolled back', resolvedBy: 'user:ops', resolvedAt: null, rca: null, aiRca: null, bugWorkItemId: 'bug_1' } : null),
    ...over,
  };
}
let seq = 0;
const ev = (eventType: string, payload: Record<string, unknown>, eventId = `evt_${++seq}`): StoredEvent => ({
  eventId, eventType, eventVersion: 1, tenantId: T, actor: 'user:x', occurredAt: '2026-01-01T00:00:00.000Z', correlationId: eventId, payload, seq, prevHash: '', entryHash: '',
} as unknown as StoredEvent);

describe('stage-gate projection', () => {
  it('spec approved → proposed PRD version (system:stage-gate) + decomposition chain; idempotent by event and content', async () => {
    const store = new InMemoryKnowledgeStore();
    const e1 = ev('spec.approved', { specId: 'spec_1', version: 1 });
    const w = (await projectStageGate(T, e1, facts()))!;
    expect(w.items[0]).toMatchObject({ kb: 'project', projectId: 'p1', itemType: 'prd', sdlcDomain: 'requirement', itemKey: 'PRD/story', status: 'proposed', sourceRef: 'spec:spec_1@v1' });
    const r = await store.applyProjection(T, w);
    expect(r.items[0]).toMatchObject({ outcome: 'created', version: 1 });
    const id = r.items[0]!.itemId!;
    expect(store.relations.map((x) => `${x.fromRef} ${x.relation} ${x.toRef}`)).toEqual([
      `ki:${id} derived_from spec:spec_1@v1`, `ki:${id} documents wi:story`, 'wi:feat decomposed_into wi:story', 'wi:epic decomposed_into wi:feat',
    ]);
    expect((await store.applyProjection(T, w)).items[0]!.outcome).toBe('duplicate_event');
    // the same spec version seen through another event (spec: approval) → unchanged
    expect((await store.applyProjection(T, (await projectStageGate(T, ev('spec.approved', { specId: 'spec_1', version: 1 }), facts()))!)).items[0]!.outcome).toBe('unchanged');
    // v2 → a new immutable version, still proposed, created by the stage gate
    const r2 = await store.applyProjection(T, (await projectStageGate(T, ev('spec.approved', { specId: 'spec_1', version: 2 }), facts()))!);
    expect(r2.items[0]).toMatchObject({ outcome: 'versioned', version: 2 });
    const item = (await store.getItem(T, id))!;
    expect(item).toMatchObject({ status: 'proposed', currentVersion: 2, createdBy: STAGE_GATE_ACTOR, sourceRef: 'spec:spec_1@v2' });
    expect((await store.versions(T, id)).every((v) => v.createdBy === STAGE_GATE_ACTOR && v.sourceEvent)).toBe(true);
  });

  it('ADR accepted → technical decision + a draft constraint created once (never re-versioned)', async () => {
    const store = new InMemoryKnowledgeStore();
    const w = (await projectStageGate(T, ev('architecture.adr_accepted', { adrId: 'adr_1' }), facts()))!;
    expect(w.items.map((i) => `${i.itemType}:${i.itemKey}:${i.status}`)).toEqual(['technical_decision:ADR-7:proposed', 'architecture_constraint:CONSTRAINT/ADR-7:draft']);
    await store.applyProjection(T, w);
    expect(store.relations.map((r) => r.relation)).toEqual(['documents', 'derived_from', 'supersedes']);
    const again = await store.applyProjection(T, { ...w, sourceEvent: 'evt_other', items: w.items.map((i) => ({ ...i, version: { ...i.version, contentHash: 'f'.repeat(64) } })) });
    expect(again.items.map((i) => i.outcome)).toEqual(['versioned', 'exists']);
  });

  it('design review, QA sign-off, release and incident gates', async () => {
    const f = facts();
    const design = (await projectStageGate(T, ev('approval.decided', { approvalId: 'ap_design', decision: 'approved', action: 'design_review:t1' }), f))!;
    expect(design.items.map((i) => `${i.itemType}:${i.itemKey}`)).toEqual(['ux_flow:UX/story', 'wireframe:WIREFRAME/story']);
    const qa = (await projectStageGate(T, ev('approval.decided', { approvalId: 'ap_qa', decision: 'approved', action: 'qa_signoff:story' }), f))!;
    expect(qa.items.map((i) => `${i.itemType}:${i.itemKey}`)).toEqual(['test_plan:TEST-PLAN/story', 'test_case:TC/story/AC-1', 'test_case:TC/story/AC-2']);
    expect(qa.items[1]!.version.content).toMatchObject({ verdict: 'passed', results: [{ evidenceId: 'ev_t1' }] });
    expect(qa.items[2]!.version.content).toMatchObject({ verdict: 'not_run' });
    expect(qa.relations).toContainEqual({ fromRef: 'wi:story', toRef: '@0', relation: 'verified_by' });
    expect(qa.relations).toContainEqual({ fromRef: 'ac:spec_1/AC-1', toRef: '@1', relation: 'verified_by' });
    expect(qa.relations).toContainEqual({ fromRef: '@1', toRef: 'evidence:ev_t1', relation: 'execution_result' });
    const rel = (await projectStageGate(T, ev('release.status_changed', { releaseId: 'rel_1', to: 'released' }), f))!;
    expect(rel.items.map((i) => `${i.itemType}:${i.itemKey}`)).toEqual(['operational_note:RELEASE/1.2.0', 'runbook:RUNBOOK/prod']);
    expect(await projectStageGate(T, ev('release.status_changed', { releaseId: 'rel_1', to: 'deploying' }), f)).toBeNull();
    const inc = (await projectStageGate(T, ev('incident.resolved', { incidentId: 'inc_1' }), f))!;
    expect(inc.items[0]).toMatchObject({ itemType: 'operational_note', itemKey: 'INCIDENT/inc_1', sdlcDomain: 'operational' });
    // rejected approvals and unrelated events produce nothing
    expect(await projectStageGate(T, ev('approval.decided', { approvalId: 'ap_qa', decision: 'rejected', action: 'qa_signoff:story' }), f)).toBeNull();
    expect(await projectStageGate(T, ev('task.state_changed', {}), f)).toBeNull();
  });

  it('projector: advances its cursor, stops on a database failure and resumes', async () => {
    const store = new InMemoryKnowledgeStore();
    const log: StoredEvent[] = [ev('work_item.created', {}), ev('spec.approved', { specId: 'spec_1', version: 1 }), ev('incident.resolved', { incidentId: 'inc_1' })];
    const events = { query: async (_t: string, q: { afterSeq?: number; limit?: number } = {}) => log.filter((e) => e.seq > (q.afterSeq ?? 0)).slice(0, q.limit ?? 200) };
    const cursor = new MemoryStageGateCursor();
    let broken = true;
    const flaky = { applyProjection: async (t: string, w: Parameters<InMemoryKnowledgeStore['applyProjection']>[1]) => { if (broken && w.items[0]?.itemType === 'operational_note') throw new Error('db down'); return store.applyProjection(t, w); } };
    const p = new StageGateProjector({ events: events as never, facts: facts(), store: flaky, cursor });
    const r1 = await p.projectTenant(T);
    expect(r1).toMatchObject({ projected: 1, versions: 1, lastSeq: log[1]!.seq });
    expect(r1.stopped).toMatch(/incident.resolved .*db down/);
    broken = false;
    const r2 = await p.projectTenant(T);
    expect(r2).toMatchObject({ events: 1, projected: 1, lastSeq: log[2]!.seq });
    expect(r2.stopped).toBeUndefined();
    expect((await p.projectTenant(T)).events).toBe(0);
    expect((await store.listItems(T, { limit: 10 })).map((i) => i.itemKey).sort()).toEqual(['INCIDENT/inc_1', 'PRD/story']);
  });

  it('cursor seeds from the last projected event, else starts at the chain head (no backfill by default)', async () => {
    const heads = new Map([['a', 50], ['b', 9]]);
    const c = new MemoryStageGateCursor({ seed: async (t) => (t === 'a' ? 40 : 0), heads: async () => heads });
    expect((await c.get('a')).lastSeq).toBe(40);
    expect((await c.get('b')).lastSeq).toBe(9);
    expect(await c.pendingTenants()).toEqual(['a']);
    const bf = new MemoryStageGateCursor({ seed: async () => 0, heads: async () => heads }, true);
    expect((await bf.get('b')).lastSeq).toBe(0);
  });
});
