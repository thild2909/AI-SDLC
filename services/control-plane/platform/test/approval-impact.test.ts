/** Orchestrator approvals (InboxService.RequestApproval over gRPC) are enriched with Knowledge Graph impact like deploy / architecture approvals. */
import type * as grpc from '@grpc/grpc-js';
import { describe, expect, it } from 'vitest';
import { jsonToStruct } from '../src/grpc/codec.js';
import { PlatformGrpcServer, enrichApprovalImpact, type GrpcDeps } from '../src/grpc/server.js';
import { ImpactService } from '../src/impact/impact.service.js';
import { FakeKnowledgeImpact } from '../src/impact/knowledge-impact.client.js';
import type { ImpactFacts } from '../src/impact/store.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const T = 't_appr_impact';

const facts: ImpactFacts = {
  workItems: async (_t, ids) => ids.filter((i) => i === 'wi_1').map((i) => ({ workItemId: i, projectId: 'p1', title: 'Checkout', riskTier: 'T2' as const, ownershipPaths: ['services/pay/**'] })),
  repositories: async () => [],
  componentLinks: async () => [{ projectId: 'p1', componentKey: 'payments', repo: 'https://github.com/acme/shop', paths: ['services/pay/**'], owners: [] }] as Any,
  changedFiles: async () => [],
  designs: async () => [],
  mergedChanges: async () => [],
};

function server(impact: ImpactService | undefined) {
  const requested: Any[] = [];
  const deps = {
    workflows: { getTask: async (_t: string, id: string) => (id === 't_1' ? { taskId: 't_1', workItemId: 'wi_1' } : Promise.reject(new Error('nf'))) },
    workItems: { get: async () => ({ workItemId: 'wi_1', projectId: 'p1' }) },
    inbox: { requestApproval: async (_t: string, input: Any) => { requested.push(input); return { item: { itemId: 'ib_1' }, approval: {} }; } },
    ...(impact ? { impact } : {}),
  };
  const h = new PlatformGrpcServer(deps as unknown as GrpcDeps, '').handlers().inbox.RequestApproval as unknown as grpc.handleUnaryCall<Any, Any>;
  const call = (req: Any) => new Promise<Any>((res, rej) => h({ request: req, metadata: { get: () => [] } } as Any, (e: Any, r: Any) => (e ? rej(e) : res(r))));
  return { requested, call };
}

const request = { scope: { tenantId: T, projectId: 'p1', principal: 'orchestrator' }, taskId: 't_1', workItemId: 'wi_1', action: 'merge:wi_1', sideEffectClass: 'SIDE_EFFECT_CLASS_SE3',
  package: jsonToStruct({ summary: 'merge the result', tier: 'T2', impact: { affected_components: ['ui'], blast_radius: 'low' } }) };

describe('RequestApproval impact enrichment', () => {
  it('graph basis: dependents from the Knowledge Graph, radius never below the caller, digest in details', async () => {
    const kg = new FakeKnowledgeImpact().set('component', 'github.com/acme/shop#payments', [
      { kind: 'service', identityKey: 'svc:checkout' }, { kind: 'component', identityKey: 'github.com/acme/shop#orders' },
      { kind: 'module', identityKey: 'github.com/acme/shop:services/pay/charge.test.ts', depth: 2 },
    ]);
    const s = server(new ImpactService({ facts, knowledge: kg }));
    expect(await s.call(request)).toEqual({ inboxItemId: 'ib_1' });
    const impact = s.requested[0].package.impact;
    expect(impact).toMatchObject({ basis: 'graph', affectedServices: ['svc:checkout'], affectedTests: ['github.com/acme/shop:services/pay/charge.test.ts'] });
    expect(impact.affectedComponents).toEqual(expect.arrayContaining(['ui', 'github.com/acme/shop#orders']));
    expect(impact.affectedWorkItems).toContain('wi_1');
    expect(['medium', 'high']).toContain(impact.blastRadius);
    expect(s.requested[0].package.details.impactAnalysis).toMatchObject({ basis: 'graph' });
    expect(kg.calls.every((c) => c.tenantId === T)).toBe(true);
  });

  it('heuristic basis when the graph knows nothing / is unavailable: caller radius and components kept', async () => {
    const down = new FakeKnowledgeImpact(); down.failWith = new Error('UNAVAILABLE');
    for (const kg of [new FakeKnowledgeImpact(), down]) {
      const s = server(new ImpactService({ facts, knowledge: kg }));
      await s.call(request);
      expect(s.requested[0].package.impact).toMatchObject({ basis: 'heuristic', blastRadius: 'low', affectedComponents: ['ui'] });
      expect(s.requested[0].package.details.impactAnalysis).toMatchObject({ basis: 'heuristic' });
    }
  });

  it('not wired ⇒ the package is unchanged (no basis)', async () => {
    const s = server(undefined);
    await s.call(request);
    expect(s.requested[0].package.impact).toEqual({ summary: 'merge the result', affectedComponents: ['ui'], blastRadius: 'low' });
  });

  it('enrichApprovalImpact keeps a higher caller radius', () => {
    const graph = { basis: 'graph' as const, reason: null, seeds: [], hits: [], analyzedAt: 'x', graphBlastRadius: 'low' as const,
      affected: { components: [], services: ['s'], modules: [], endpoints: [], data: [], workItems: [], tests: [] } } as Any;
    expect(enrichApprovalImpact({ summary: 's', affectedComponents: [], blastRadius: 'high' }, graph)).toMatchObject({ basis: 'graph', blastRadius: 'high', affectedServices: ['s'] });
  });
});
