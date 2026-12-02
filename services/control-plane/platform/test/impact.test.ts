/** Change impact analysis (KnowledgeService.Impact) + design → code traceability: pure model, service, projection, approvals. */
import { describe, expect, it } from 'vitest';
import type { StoredEvent } from '../src/events/chain.js';
import { deployImpact } from '../src/deployments/deployments.service.js';
import { ImpactService, buildDesignCode, linkTouched, repoCandidates } from '../src/impact/impact.service.js';
import { FakeKnowledgeImpact, toImpactNode } from '../src/impact/knowledge-impact.client.js';
import {
  classifyHits, graphBlastRadius, kgKey, normalizeRepo, normalizeRepoPath, packageImpact, pathCovered, reportDigest, staticPrefix,
  type ImpactReport,
} from '../src/impact/model.js';
import type { ComponentLinkFact, DesignFact, ImpactFacts, MergedChangeFact, RepoFact, WorkItemImpactFact } from '../src/impact/store.js';
import { TraceabilityApi } from '../src/traceability/api.js';
import { designLinksChange, projectEvent, type TaskFact, type TraceFacts, type EvidenceFact } from '../src/traceability/projection.js';
import type { TraceabilityService } from '../src/traceability/traceability.service.js';

const T = 't_impact';

class Facts implements ImpactFacts {
  wis = new Map<string, WorkItemImpactFact>();
  repos: RepoFact[] = [];
  links: ComponentLinkFact[] = [];
  files = new Map<string, string[]>();
  designList = new Map<string, DesignFact[]>();
  merged = new Map<string, MergedChangeFact[]>();
  async workItems(_t: string, ids: readonly string[]) { return ids.flatMap((i) => (this.wis.has(i) ? [this.wis.get(i)!] : [])); }
  async repositories() { return this.repos; }
  async componentLinks() { return this.links; }
  async changedFiles(_t: string, id: string) { return this.files.get(id) ?? []; }
  async designs(_t: string, id: string) { return this.designList.get(id) ?? []; }
  async mergedChanges(_t: string, id: string) { return this.merged.get(id) ?? []; }
}

const wi = (id: string, paths: string[] = []): WorkItemImpactFact => ({ workItemId: id, projectId: 'p1', title: `story ${id}`, riskTier: 'T2', ownershipPaths: paths });

describe('impact model (identity keys, paths, classification, radius)', () => {
  it('ports the KG identity normalisation of the AI service', () => {
    expect(normalizeRepo('https://github.com/Acme/App.git')).toBe('github.com/acme/app');
    expect(normalizeRepo('git@github.com:Acme/App.git')).toBe('github.com/acme/app');
    expect(normalizeRepo('acme/app/')).toBe('acme/app');
    expect(normalizeRepoPath('./src//auth/../api/')).toBe('src/api');
    expect(normalizeRepoPath('/')).toBe('.');
    expect(kgKey.component('https://github.com/Acme/App', '  Auth   Service ')).toBe('github.com/acme/app#auth service');
    expect(kgKey.module('acme/app', './src/a.ts')).toBe('acme/app:src/a.ts');
    expect(kgKey.workItem('wi_1')).toBe('work_item:wi_1');
    expect(repoCandidates('github', 'Acme/App')).toEqual(['github.com/acme/app', 'acme/app']);
    expect(repoCandidates('github', 'github.com/acme/app')).toEqual(['github.com/acme/app']);
    expect(repoCandidates('local', '/repos/app')).toEqual(['/repos/app']); // identity.py keeps the leading slash
  });

  it('matches globs, directories and static prefixes', () => {
    expect(staticPrefix('src/auth/**')).toBe('src/auth');
    expect(staticPrefix('src/*.ts')).toBe('src');
    expect(staticPrefix('README.md')).toBe('README.md');
    expect(pathCovered('src/auth/**', 'src/auth/login.ts')).toBe(true);
    expect(pathCovered('src/auth', 'src/auth/login.ts')).toBe(true);
    expect(pathCovered('src/auth', 'src/authz/x.ts')).toBe(false);
    expect(pathCovered('*.md', 'docs/a.md')).toBe(true);
    expect(linkTouched({ paths: ['services/pay/**'] }, ['services/pay/api.ts'], [])).toBe(true);
    expect(linkTouched({ paths: ['services/pay/**'] }, [], ['services/pay/sub/**'])).toBe(true);
    expect(linkTouched({ paths: ['services/pay/**'] }, ['services/web/x.ts'], ['services/web/**'])).toBe(false);
    expect(linkTouched({ paths: [] }, ['a.ts'], ['**'])).toBe(false);
  });

  it('classifies dependents and excludes the seeds themselves', () => {
    const a = classifyHits([
      { kind: 'component', key: 'r#pay', depth: 1, state: null, via: 's' },
      { kind: 'service', key: 'svc:billing', depth: 2, state: null, via: 's' },
      { kind: 'module', key: 'r:src/pay.ts', depth: 1, state: null, via: 's' },
      { kind: 'module', key: 'r:test/pay.test.ts', depth: 1, state: null, via: 's' },
      { kind: 'module', key: 'r:src/pay_test.go', depth: 1, state: null, via: 's' },
      { kind: 'work_item', key: 'work_item:S2', depth: 1, state: 'open', via: 's' },
      { kind: 'table', key: 'pg|public.orders', depth: 2, state: null, via: 's' },
      { kind: 'api_endpoint', key: 'svc:pay|POST|/charge', depth: 1, state: null, via: 's' },
      { kind: 'component', key: 'seed', depth: 0, state: null, via: 's' },
    ], new Set(['seed']));
    expect(a.components).toEqual(['r#pay']);
    expect(a.services).toEqual(['svc:billing']);
    expect(a.modules).toEqual(['r:src/pay.ts']);
    expect(a.tests).toEqual(['r:src/pay_test.go', 'r:test/pay.test.ts']);
    expect(a.workItems).toEqual(['S2']);
    expect(a.data).toEqual(['pg|public.orders']);
    expect(a.endpoints).toEqual(['svc:pay|POST|/charge']);
  });

  it('derives the blast radius from what depends on the change', () => {
    const empty = classifyHits([]);
    expect(graphBlastRadius(empty)).toBe('low');
    expect(graphBlastRadius({ ...empty, components: ['a', 'b'] })).toBe('medium');
    expect(graphBlastRadius({ ...empty, services: ['a', 'b', 'c'] })).toBe('high');
    expect(graphBlastRadius({ ...empty, services: ['a', 'b'], components: ['c', 'd', 'e'] })).toBe('high');
    expect(graphBlastRadius({ ...empty, modules: ['a', 'b', 'c'] })).toBe('low');
  });

  it('labels the basis: graph radius (with a policy floor) or the heuristic', () => {
    expect(packageImpact(null, 'high')).toEqual({ blastRadius: 'high', basis: 'heuristic' });
    const r: ImpactReport = { basis: 'graph', reason: null, seeds: [], hits: [], affected: { ...classifyHits([]), services: ['svc:a'], workItems: ['S2'], tests: ['r:t.test.ts'] }, graphBlastRadius: 'low', analyzedAt: 'now' };
    expect(packageImpact(r, 'high')).toMatchObject({ blastRadius: 'low', basis: 'graph', affectedServices: ['svc:a'], affectedWorkItems: ['S2'], affectedTests: ['r:t.test.ts'] });
    expect(packageImpact(r, 'high', 'medium').blastRadius).toBe('medium');
    expect(packageImpact({ ...r, basis: 'heuristic', graphBlastRadius: null }, 'medium')).toEqual({ blastRadius: 'medium', basis: 'heuristic' });
    expect(reportDigest(r)!.counts).toMatchObject({ services: 1, workItems: 1, tests: 1 });
    expect(reportDigest(null)).toBeNull();
  });

  it('decodes Impact result structs', () => {
    expect(toImpactNode({ node_id: 'n1', kind: 'module', identity_key: 'r:a', depth: 2, state: '' })).toEqual({ nodeId: 'n1', kind: 'module', identityKey: 'r:a', depth: 2, state: null });
  });
});

describe('ImpactService.analyze', () => {
  const world = () => {
    const facts = new Facts();
    facts.wis.set('S1', wi('S1', ['services/pay/**']));
    facts.links = [
      { componentKey: 'Payments', repo: 'https://github.com/acme/shop', paths: ['services/pay/**'], owners: [] },
      { componentKey: 'Web', repo: 'https://github.com/acme/shop', paths: ['apps/web/**'], owners: [] },
    ];
    facts.repos = [{ provider: 'github', externalRef: 'acme/shop' }];
    facts.files.set('S1', ['services/pay/charge.ts']);
    return facts;
  };

  it('seeds work items, touched components and changed files; uses graph dependents', async () => {
    const facts = world();
    const kg = new FakeKnowledgeImpact()
      .set('work_item', 'work_item:S1', [{ kind: 'work_item', identityKey: 'work_item:F1' }])
      .set('component', 'github.com/acme/shop#payments', [
        { kind: 'service', identityKey: 'svc:checkout' }, { kind: 'component', identityKey: 'github.com/acme/shop#orders' },
        { kind: 'module', identityKey: 'github.com/acme/shop:services/pay/charge.test.ts', depth: 2 },
      ]);
    const svc = new ImpactService({ facts, knowledge: kg });
    const r = await svc.analyze(T, { projectId: 'p1', workItemIds: ['S1'] });
    expect(r.basis).toBe('graph');
    expect(r.seeds.map((s) => `${s.kind}:${s.key}:${s.found}`)).toEqual([
      'work_item:work_item:S1:true', 'component:github.com/acme/shop#payments:true',
      'module:github.com/acme/shop:services/pay/charge.ts:false', 'module:acme/shop:services/pay/charge.ts:false',
    ]);
    expect(r.affected).toMatchObject({ services: ['svc:checkout'], components: ['github.com/acme/shop#orders'], workItems: ['F1'], tests: ['github.com/acme/shop:services/pay/charge.test.ts'] });
    expect(r.graphBlastRadius).toBe('medium');
    expect(kg.calls.every((c) => c.tenantId === T)).toBe(true);
  });

  it('falls back to the heuristic when the graph knows nothing of the change', async () => {
    const r = await new ImpactService({ facts: world(), knowledge: new FakeKnowledgeImpact() }).analyze(T, { projectId: 'p1', workItemIds: ['S1'] });
    expect(r.basis).toBe('heuristic');
    expect(r.reason).toMatch(/no data/);
    expect(r.graphBlastRadius).toBeNull();
  });

  it('falls back to the heuristic when the knowledge service fails or is not configured', async () => {
    const kg = new FakeKnowledgeImpact();
    kg.failWith = Object.assign(new Error('connect ECONNREFUSED'), { code: 14 });
    const r = await new ImpactService({ facts: world(), knowledge: kg }).analyze(T, { projectId: 'p1', workItemIds: ['S1'] });
    expect(r).toMatchObject({ basis: 'heuristic' });
    expect(r.reason).toMatch(/unavailable: connect ECONNREFUSED/);
    expect((await new ImpactService({ facts: world() }).analyze(T, { projectId: 'p1', workItemIds: ['S1'] })).reason).toBe('knowledge graph not configured');
    expect((await new ImpactService({ facts: new Facts(), knowledge: new FakeKnowledgeImpact() }).analyze(T, { projectId: 'p1' })).reason).toMatch(/nothing of the change/);
  });

  it('seeds explicitly named architecture components (diagram node ids)', async () => {
    const facts = world();
    facts.files.clear(); facts.wis.clear();
    const kg = new FakeKnowledgeImpact().set('component', 'github.com/acme/shop#web', []);
    const r = await new ImpactService({ facts, knowledge: kg }).analyze(T, { projectId: 'p1', componentKeys: ['Web'] });
    expect(r.seeds.map((s) => s.key)).toEqual(['github.com/acme/shop#web']);
    expect(r).toMatchObject({ basis: 'graph', graphBlastRadius: 'low' });
  });

  it('analyzeWorkItem returns null for an unknown work item', async () => {
    expect(await new ImpactService({ facts: new Facts() }).analyzeWorkItem(T, 'nope')).toBeNull();
  });
});

describe('design → code traceability', () => {
  const design = (id: string, paths: string[], schema = 'design-note@1'): DesignFact => ({ evidenceId: id, taskId: `task_${id}`, role: 'architect', title: id, ownershipPaths: paths, summary: `{"output_schema":"${schema}"}`, createdAt: '2026-01-01T00:00:00.000Z' });

  it('links designs to merged changes by ownership paths, else by the story; files to components', () => {
    const v = buildDesignCode({
      workItemId: 'S1',
      designs: [design('ev_api', ['services/pay/**']), design('ev_ui', ['apps/web/**'], 'ui-spec@1'), design('ev_any', [], 'data-model@1')],
      merged: [{ repo: 'https://github.com/Acme/Shop', sha: 'ABC123', number: 7, url: 'https://x/7', mergedAt: 't' }],
      files: ['services/pay/charge.ts', './services/pay/charge.ts', 'README.md'],
      links: [{ componentKey: 'Payments', repo: 'r', paths: ['services/pay/**'], owners: [] }],
    });
    expect(v.changes).toEqual([expect.objectContaining({ ref: 'github.com/acme/shop@abc123', number: 7, files: ['README.md', 'services/pay/charge.ts'] })]);
    expect(v.designs.map((d) => d.schema)).toEqual(['design-note@1', 'ui-spec@1', 'data-model@1']);
    expect(v.links).toEqual([
      { designEvidenceId: 'ev_api', changeRef: 'github.com/acme/shop@abc123', basis: 'ownership', files: ['services/pay/charge.ts'] },
      { designEvidenceId: 'ev_any', changeRef: 'github.com/acme/shop@abc123', basis: 'work_item', files: [] },
    ]);
    expect(v.modules).toEqual([
      { changeRef: 'github.com/acme/shop@abc123', path: 'README.md', components: [] },
      { changeRef: 'github.com/acme/shop@abc123', path: 'services/pay/charge.ts', components: ['Payments'] },
    ]);
  });

  it('designLinksChange: ownership overlap, or no scope / no file list', () => {
    expect(designLinksChange(['src/**'], ['src/a.ts'])).toBe(true);
    expect(designLinksChange(['web/**'], ['src/a.ts'])).toBe(false);
    expect(designLinksChange([], ['src/a.ts'])).toBe(true);
    expect(designLinksChange(['web/**'], [])).toBe(true);
  });

  const ev = (eventType: string, payload: Record<string, unknown>, extra: Partial<StoredEvent> = {}) => ({
    seq: 1, eventId: 'evt_1', tenantId: T, eventType, eventVersion: 1, actor: 'system', occurredAt: 't', correlationId: 'c', payload, schemaRef: '', prevHash: '', entryHash: '', ...extra,
  }) as StoredEvent;
  const baseFacts = (): TraceFacts => ({
    project: async () => null, workItem: async () => null, task: async () => null, evidence: async () => null, approval: async () => null,
    specVersion: async () => null, release: async () => null, incident: async () => null,
  });

  it('projects code_change ─DERIVED_FROM→ design on merge (only for owning designs)', async () => {
    const f: TraceFacts = {
      ...baseFacts(),
      designs: async () => [{ evidenceId: 'ev_api', ownershipPaths: ['services/pay/**'] }, { evidenceId: 'ev_ui', ownershipPaths: ['apps/web/**'] }],
      changedFiles: async () => ['services/pay/charge.ts'],
    };
    const { batch } = await projectEvent(T, ev('work_item.result_merged', { repo: 'acme/shop', sha: 'abc', url: 'u', number: 7 }, { workItemId: 'S1', projectId: 'p1' }), f);
    const derived = batch!.edges.filter((e) => e.rel === 'DERIVED_FROM');
    expect(derived).toEqual([{ from: { kind: 'code_change', identity: { repo: 'acme/shop', sha: 'abc' } }, to: { kind: 'design', identity: { ref: 'ev_api' } }, rel: 'DERIVED_FROM', source: 'derived' }]);
    // facts without the optional design methods keep the previous batch
    const plain = await projectEvent(T, ev('work_item.result_merged', { repo: 'acme/shop', sha: 'abc' }, { workItemId: 'S1' }), baseFacts());
    expect(plain.batch!.edges.map((e) => e.rel)).toEqual(['YIELDS']);
  });

  it('links a design recorded after the merge to the already merged changes', async () => {
    const task: TaskFact = { taskId: 'task_1', workItemId: 'S1', title: 'design', role: 'architect', status: 'completed' };
    const evd: EvidenceFact = { evidenceId: 'ev_new', projectId: 'p1', subjectKind: 'task', subjectId: 'task_1', method: 'harness_completion', result: 'passed', summary: '{"output_schema":"design-note@1"}' };
    const f: TraceFacts = {
      ...baseFacts(), task: async () => task, evidence: async () => evd,
      designs: async () => [{ evidenceId: 'ev_new', ownershipPaths: [] }], changedFiles: async () => [], mergedChanges: async () => [{ repo: 'acme/shop', sha: 'abc' }],
    };
    const { batch } = await projectEvent(T, ev('evidence.created', { evidenceId: 'ev_new' }), f);
    expect(batch!.edges).toContainEqual({ from: { kind: 'code_change', identity: { repo: 'acme/shop', sha: 'abc' } }, to: { kind: 'design', identity: { ref: 'ev_new' } }, rel: 'DERIVED_FROM', source: 'derived' });
  });
});

describe('approval packages use graph impact with the heuristic as fallback', () => {
  const graph = (over: Partial<ImpactReport['affected']>, radius: ImpactReport['graphBlastRadius']): ImpactReport =>
    ({ basis: 'graph', reason: null, seeds: [], hits: [], affected: { ...classifyHits([]), ...over }, graphBlastRadius: radius, analyzedAt: 't' });

  it('deploy: heuristic without graph data', () => {
    expect(deployImpact(null, 'high', true, ['S1'])).toEqual({ affectedComponents: ['S1'], blastRadius: 'high', basis: 'heuristic' });
  });
  it('deploy: graph radius, production floor medium, work items kept', () => {
    const p = deployImpact(graph({ components: ['r#pay'], workItems: ['F1'], tests: ['r:t.test.ts'] }, 'low'), 'high', true, ['S1']);
    expect(p).toEqual({ affectedComponents: ['r#pay'], blastRadius: 'medium', basis: 'graph', affectedServices: [], affectedWorkItems: ['S1', 'F1'], affectedTests: ['r:t.test.ts'] });
    expect(deployImpact(graph({}, 'low'), 'medium', false, ['S1'])).toMatchObject({ affectedComponents: ['S1'], blastRadius: 'low', basis: 'graph' });
  });
});

describe('TraceabilityApi impact endpoints', () => {
  const caller = { tenantId: T } as never;
  it('404 for an unknown work item, report for a known one', async () => {
    const facts = new Facts();
    facts.wis.set('S1', wi('S1'));
    const api = new TraceabilityApi({} as TraceabilityService, undefined, new ImpactService({ facts }));
    await expect(api.impact(caller, 'nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await api.impact(caller, 'S1')).toMatchObject({ workItemId: 'S1', projectId: 'p1', basis: 'heuristic' });
    expect(await api.designCode(caller, 'S1')).toEqual({ workItemId: 'S1', designs: [], changes: [], links: [], modules: [] });
  });
  it('is reported as unavailable when not wired', async () => {
    await expect(new TraceabilityApi({} as TraceabilityService).impact(caller, 'S1')).rejects.toMatchObject({ code: 'PLATFORM_BLOCKED' });
  });
});
