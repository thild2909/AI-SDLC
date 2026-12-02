/** Artifact versioning (migration 0059): design versions by content hash + supersedes chain, release baselines. */
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/util.js';
import { buildBaseline, designContent, designKey, planDesignVersion, verifyBaseline, type BaselineFacts, type DesignCandidate } from '../src/versions/model.js';
import { InMemoryVersionsRepo } from '../src/versions/store.js';
import { ArtifactVersionService } from '../src/versions/versions.service.js';

const completion = (schema: string, artifact: unknown) => JSON.stringify({ output_schema: schema, design_artifact: artifact, status: 'ok' });
const cand = (evidenceId: string, summary: string, over: Partial<DesignCandidate> = {}): DesignCandidate =>
  ({ evidenceId, projectId: 'p1', taskId: 't_1', workItemId: 'wi_1', summary, createdAt: '2026-01-01T00:00:00.000Z', ...over });

describe('designContent', () => {
  it('hashes the canonical design artifact (key order independent) and ignores non-design completions', () => {
    const a = designContent(completion('design-note@1', { interface_contract: 'x', components: ['a', 'b'] }))!;
    const b = designContent(JSON.stringify({ design_artifact: { components: ['a', 'b'], interface_contract: 'x' }, output_schema: 'design-note@1', status: 'other' }))!;
    expect(a.schema).toBe('design-note@1');
    expect(a.truncated).toBe(false);
    expect(a.contentHash).toBe(b.contentHash);
    expect(designContent(completion('design-note@1', { interface_contract: 'y' }))!.contentHash).not.toBe(a.contentHash);
    expect(designContent(completion('code-change@1', {}))).toBeNull();
    expect(designContent('not json')).toBeNull();
  });
  it('falls back to a flagged hash of the truncated summary', () => {
    const full = completion('ui-spec@1', { screens: [{ name: 'Login', acceptance_refs: ['AC-1'] }], notes: 'x'.repeat(3000) });
    const c = designContent(full.slice(0, 2000))!;
    expect(c).toMatchObject({ schema: 'ui-spec@1', truncated: true });
    expect(c.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('planDesignVersion', () => {
  it('starts at 1, reuses identical content and supersedes the latest on change', () => {
    expect(planDesignVersion([], 'h1')).toEqual({ kind: 'new', version: 1, supersedesVersion: null });
    const ex = [{ version: 1, contentHash: 'h1' }, { version: 2, contentHash: 'h2' }];
    expect(planDesignVersion(ex, 'h1')).toEqual({ kind: 'existing', version: 1 });
    expect(planDesignVersion(ex, 'h3')).toEqual({ kind: 'new', version: 3, supersedesVersion: 2 });
  });
});

describe('ArtifactVersionService.syncDesigns', () => {
  it('versions design evidence per work item + schema with a supersedes chain; re-runs are idempotent', async () => {
    const repo = new InMemoryVersionsRepo();
    const svc = new ArtifactVersionService(repo, new ManualClock());
    repo.candidates.set('t1', [
      cand('ev_1', completion('design-note@1', { interface_contract: 'v1' })),
      cand('ev_2', completion('design-note@1', { interface_contract: 'v1' }), { taskId: 't_2' }),   // same content, re-run
      cand('ev_3', completion('design-note@1', { interface_contract: 'v2' }), { taskId: 't_3' }),
      cand('ev_4', completion('data-model@1', { entities: [{ name: 'User' }] })),
      cand('ev_5', completion('design-note@1', { interface_contract: 'other' }), { workItemId: 'wi_2' }),
    ]);
    expect(await svc.syncDesigns('t1')).toEqual({ scanned: 5, created: 4, mapped: 1, skipped: 0 });
    expect(await svc.syncDesigns('t1')).toEqual({ scanned: 0, created: 0, mapped: 0, skipped: 0 });

    const v = await svc.designVersions('t1', 'wi_1');
    expect(v.designs.map((d) => [d.designKey, d.current])).toEqual([['wi_1:data-model@1', 1], ['wi_1:design-note@1', 2]]);
    const note = v.designs.find((d) => d.designKey === designKey('wi_1', 'design-note@1'))!;
    expect(note.versions.map((x) => [x.version, x.supersedesVersion, x.evidenceId, x.taskId])).toEqual([[2, 1, 'ev_3', 't_3'], [1, null, 'ev_1', 't_1']]);
    // tenant isolation of the in-memory twin mirrors RLS
    expect((await svc.designVersions('t2', 'wi_1')).designs).toEqual([]);
  });
});

const facts = (over: Partial<BaselineFacts> = {}): Omit<BaselineFacts, 'designs'> => ({
  release: { releaseId: 'rel_1', projectId: 'p1', version: '1.2.0', revision: 3, status: 'released', maxTier: 'T2', artifacts: [{ name: 'web', digest: `sha256:${'a'.repeat(64)}` }, { name: 'api', digest: `sha256:${'b'.repeat(64)}` }], releasedAt: '2026-01-02T00:00:00.000Z' },
  items: [{ workItemId: 'wi_2', title: 'B', riskTier: 'T1' }, { workItemId: 'wi_1', title: 'A', riskTier: 'T2' }],
  specs: [
    { workItemId: 'wi_1', specId: 'spec_1', version: 2, status: 'approved', contentHash: 'c2', source: 'platform_spec' },
    { workItemId: 'wi_1', specId: 'spec_1', version: 3, status: 'draft', contentHash: 'c3', source: 'platform_spec' },
  ],
  architecture: [{ documentId: 'doc_1', title: 'System', version: 4, contentHash: 'd'.repeat(64), status: 'current' }],
  ...over,
});

describe('buildBaseline', () => {
  it('pins the approved spec, the current design versions, architecture and release; deterministic hash; gaps listed', () => {
    const designs = [
      { designKey: 'wi_1:design-note@1', version: 1, schema: 'design-note@1' as const, projectId: 'p1', workItemId: 'wi_1', taskId: 't', evidenceId: 'ev_1', contentHash: 'h1', truncated: false, supersedesVersion: null, createdAt: 'x' },
      { designKey: 'wi_1:design-note@1', version: 2, schema: 'design-note@1' as const, projectId: 'p1', workItemId: 'wi_1', taskId: 't', evidenceId: 'ev_3', contentHash: 'h2', truncated: false, supersedesVersion: 1, createdAt: 'x' },
    ];
    const a = buildBaseline({ ...facts(), designs });
    expect(a.snapshot.schema).toBe('release-baseline@1');
    expect(a.snapshot.workItems.map((w) => w.workItemId)).toEqual(['wi_1', 'wi_2']);
    expect(a.snapshot.workItems[0]!.spec).toMatchObject({ specId: 'spec_1', version: 2, status: 'approved' });
    expect(a.snapshot.workItems[0]!.designs).toEqual([{ designKey: 'wi_1:design-note@1', schema: 'design-note@1', version: 2, contentHash: 'h2', evidenceId: 'ev_3', truncated: false }]);
    expect(a.snapshot.release.artifacts.map((x) => x.name)).toEqual(['api', 'web']);
    expect(a.snapshot.gaps).toEqual(['work item wi_2 has no spec version']);
    // input order does not change the hash; content does
    const b = buildBaseline({ ...facts({ items: [...facts().items].reverse() }), designs: [...designs].reverse() });
    expect(b.snapshotHash).toBe(a.snapshotHash);
    expect(buildBaseline({ ...facts(), designs: designs.slice(0, 1) }).snapshotHash).not.toBe(a.snapshotHash);
    expect(verifyBaseline(a)).toBe(true);
    expect(verifyBaseline({ snapshot: { ...a.snapshot, gaps: [] }, snapshotHash: a.snapshotHash })).toBe(false);
  });
  it('flags a missing architecture version and an unapproved spec', () => {
    const r = buildBaseline({ ...facts({ architecture: [], specs: [{ workItemId: 'wi_1', specId: 's', version: 1, status: 'proposed', contentHash: null, source: 'spec_requirements' }], items: [{ workItemId: 'wi_1', title: 'A', riskTier: 'T1' }] }), designs: [] });
    expect(r.snapshot.gaps).toEqual(['work item wi_1: spec s v1 is proposed, not approved', 'project p1 has no architecture document version in force']);
  });
});

describe('ArtifactVersionService.captureBaseline', () => {
  it('versions pending designs first, stores one immutable baseline per release revision and verifies it', async () => {
    const repo = new InMemoryVersionsRepo();
    const svc = new ArtifactVersionService(repo, new ManualClock());
    repo.facts.set('t1/rel_1', facts());
    repo.candidates.set('t1', [cand('ev_1', completion('ui-spec@1', { screens: [] }))]);
    const first = await svc.captureBaseline('t1', 'rel_1', { actor: 'system:orchestrator', deploymentId: 'dep_1' });
    expect(first.created).toBe(true);
    expect(first.baseline).toMatchObject({ releaseId: 'rel_1', releaseRevision: 3, releaseVersion: '1.2.0', deploymentId: 'dep_1', capturedBy: 'system:orchestrator' });
    expect(first.baseline.baselineId).toMatch(/^bl_/);
    expect(first.baseline.snapshot.workItems.find((w) => w.workItemId === 'wi_1')!.designs.map((d) => d.schema)).toEqual(['ui-spec@1']);
    // new design content after the capture does not alter the stored baseline of the same revision
    repo.candidates.get('t1')!.push(cand('ev_2', completion('ui-spec@1', { screens: [{ name: 'New' }] })));
    const again = await svc.captureBaseline('t1', 'rel_1', { actor: 'user:ann' });
    expect(again.created).toBe(false);
    expect(again.baseline.baselineId).toBe(first.baseline.baselineId);
    const list = await svc.baselines('t1', 'rel_1');
    expect(list.items).toHaveLength(1);
    expect(list.items[0]!.intact).toBe(true);
    await expect(svc.captureBaseline('t1', 'rel_missing', { actor: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
