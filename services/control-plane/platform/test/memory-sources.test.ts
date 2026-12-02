/** Memory revalidation trigger: MemoryService.SourceChanged on spec approval / supersede (best effort, non-blocking). */
import { describe, expect, it } from 'vitest';
import { FakeMemorySourceClient, SourceChangeNotifier, type MemorySourceClient } from '../src/clients/memory-sources.client.js';
import { SpecService } from '../src/work/specs.service.js';
import { workWorld, specBody } from './helpers.js';

const human = (id: string) => ({ kind: 'human' as const, id });

describe('SourceChangeNotifier', () => {
  it('is fire-and-forget: notify returns before the call settles; failures are logged, never thrown', async () => {
    let release!: () => void;
    const slow: MemorySourceClient = { sourceChanged: () => new Promise((r) => { release = () => r({ checked: 1, consistent: [], invalidated: ['m1'], unavailable: [] }); }) };
    const warnings: unknown[] = [];
    const n = new SourceChangeNotifier(slow, { warn: (d) => warnings.push(d) });
    n.notify({ tenantId: 't', kind: 'spec', ref: 's1', reason: 'r' });
    let settled = false;
    const done = n.settled().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await done;
    const failing = new FakeMemorySourceClient(); failing.failWith = new Error('UNAVAILABLE');
    const n2 = new SourceChangeNotifier(failing, { warn: (d) => warnings.push(d) });
    expect(() => n2.notify({ tenantId: 't', kind: 'adr', ref: 'adr_1', reason: 'r' })).not.toThrow();
    await n2.settled();
    expect(warnings).toHaveLength(1);
  });
  it('drops empty refs / unknown kinds and is a no-op without a client', async () => {
    const f = new FakeMemorySourceClient();
    const n = new SourceChangeNotifier(f);
    n.notify([{ tenantId: 't', kind: 'spec', ref: ' ', reason: 'r' }, { tenantId: 't', kind: 'nope' as 'spec', ref: 'x', reason: 'r' }]);
    await n.settled();
    expect(f.calls).toHaveLength(0);
    expect(() => new SourceChangeNotifier(null).notify({ tenantId: 't', kind: 'spec', ref: 'x', reason: 'r' })).not.toThrow();
  });
});

describe('SpecService.approve → SourceChanged', () => {
  it('notifies the approved spec (+ version) and every superseded version, scoped to the work item project', async () => {
    const w = await workWorld(); // spec v1 approved without a notifier
    const fake = new FakeMemorySourceClient();
    const notifier = new SourceChangeNotifier(fake);
    const specs = new SpecService(w.store, w.events, w.clock, notifier);
    await specs.approve(w.tenantId, w.spec.specId, 1, human('bob')).catch(() => undefined); // already approved → refused, nothing sent
    await notifier.settled();
    expect(fake.calls).toHaveLength(0);
    const ac = specBody().acceptanceCriteria[0]!;
    await specs.amendAcceptanceCriterion(w.tenantId, w.spec.specId, { acId: ac.acId, after: { ...ac, statement: `${ac.statement} (amended)` }, reason: 'clarified', approvedBy: 'human:ann' });
    await specs.submitForReview(w.tenantId, w.spec.specId, 2, human('ann'));
    await specs.approve(w.tenantId, w.spec.specId, 2, human('bob'));
    await notifier.settled();
    expect(fake.calls.map((c) => `${c.kind}:${c.ref}`)).toEqual([`spec:${w.spec.specId}`, `spec:${w.spec.specId}@2`, `spec:${w.spec.specId}@1`]);
    expect(fake.calls.every((c) => c.tenantId === w.tenantId && c.projectId === 'p1')).toBe(true);
    expect(fake.calls[0]!.reason).toMatch(/v2 approved \(supersedes v1\)/);
  });
  it('an unavailable memory service never fails the approval', async () => {
    const w = await workWorld();
    const fake = new FakeMemorySourceClient(); fake.failWith = new Error('UNAVAILABLE');
    const specs = new SpecService(w.store, w.events, w.clock, new SourceChangeNotifier(fake));
    const ac = specBody().acceptanceCriteria[0]!;
    await specs.amendAcceptanceCriterion(w.tenantId, w.spec.specId, { acId: ac.acId, after: { ...ac, statement: 'changed' }, reason: 'x', approvedBy: 'human:ann' });
    await specs.submitForReview(w.tenantId, w.spec.specId, 2, human('ann'));
    await expect(specs.approve(w.tenantId, w.spec.specId, 2, human('bob'))).resolves.toMatchObject({ status: 'approved' });
  });
});
