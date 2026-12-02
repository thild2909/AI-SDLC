/** Deployment triage over gRPC (MSN_OPS_TRIAGE_GRPC=1): request mapping to msn.ai.v1.TriageDeploymentRequest against an in-process fake IntelligenceService, and config selection. */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testConfig } from '../src/config/config.js';
import { structToJson } from '../src/grpc/codec.js';
import { LOADER_OPTIONS } from '../src/grpc/proto.js';
import { GrpcDeploymentTriageClient, loadTriageConfig, toTriageProto } from '../src/deployments/triage.js';

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const protoDir = testConfig().MSN_PROTO_DIR;

const request = {
  trigger: 'verify_failed', releaseId: 'rel_1', deploymentId: 'dep_1', projectId: 'p', version: 'v1.4.0', environment: 'prod-eu', environmentKind: 'production', production: true,
  reason: 'verification failed', healthy: false,
  verify: [{ kind: 'smoke', passed: false, summary: '1/2 failed', observations: { evidenceId: 'ev_1', method: undefined } }, { kind: 'canary', passed: false, notRun: true, summary: 'not run', observations: {} }],
  metrics: [], changes: [{ ref: 'cs_1', workItemId: 'WI-7', title: 'Pricing', riskTier: 'T2', headCommit: 'abc', files: ['src/p.ts'] }],
  logs: [{ line: 'TypeError', at: '2026-12-02T10:00:00Z', stream: 'stderr', source: 'deploy:dep_1' }],
  rollback: { available: true, strategy: 'redeploy_previous', toVersion: 'v1.3.9', status: '' },
};

describe('GrpcDeploymentTriageClient', () => {
  const seen: Array<{ req: Any; md: grpc.Metadata }> = [];
  let server: grpc.Server;
  let addr = '';
  beforeAll(async () => {
    const def = protoLoader.loadSync(['msn/common/v1/common.proto', 'msn/ai/v1/ai.proto'], { ...LOADER_OPTIONS, includeDirs: [protoDir] });
    const svc = (grpc.loadPackageDefinition(def) as Any)['msn']['ai']['v1']['IntelligenceService'] as grpc.ServiceClientConstructor;
    server = new grpc.Server();
    server.addService(svc.service, {
      TriageDeployment: (call: grpc.ServerUnaryCall<Any, Any>, cb: grpc.sendUnaryData<Any>) => {
        seen.push({ req: call.request, md: call.metadata });
        cb(null, {
          reportId: 'TRI-1', trigger: call.request.trigger, releaseId: call.request.releaseId, deploymentId: call.request.deploymentId, recommendedAction: 'rollback',
          actionRationale: 'smoke failed after CS-1', allowedActions: ['rollback', 'hold', 'escalate'], decidedBy: 'rule', summary: 's', sideEffects: 'none',
          hypotheses: [{ id: 'H-1', title: 'Pricing regression', category: 'code_change', confidence: 0.7, evidenceRefs: ['log:1'], suspectedChangeRef: 'cs_1', suspectedWorkItemId: 'WI-7' }],
          suspectedChangeRef: 'cs_1', suspectedWorkItemId: 'WI-7', grounding: { claimsChecked: 2, claimsDropped: 0, hypothesesDropped: 0 },
        });
      },
    });
    const port = await new Promise<number>((res, rej) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))));
    addr = `127.0.0.1:${port}`;
  });
  afterAll(() => server.forceShutdown());

  it('maps the camelCase request onto the proto and returns the report', async () => {
    const c = new GrpcDeploymentTriageClient(protoDir, addr, 5_000, 'tok');
    expect(c.url).toBe(`grpc://${addr}`);
    const rep = await c.triage('t1', request);
    c.close();
    expect(rep.recommendedAction).toBe('rollback');
    expect(rep.hypotheses[0]!.suspectedChangeRef).toBe('cs_1');
    expect(rep.grounding.claimsChecked).toBe(2);
    const { req, md } = seen[0]!;
    expect(req.scope.tenantId).toBe('t1');
    expect(md.get('x-msn-tenant')).toEqual(['t1']);
    expect(md.get('authorization')).toEqual(['Bearer tok']);
    expect(req.healthy).toBe(false);
    expect(req.verify[1].notRun).toBe(true);
    expect(structToJson(req.verify[0].observations)).toEqual({ evidenceId: 'ev_1' });
    expect(req.changes[0].files).toEqual(['src/p.ts']);
    expect(req.rollback.toVersion).toBe('v1.3.9');
  });

  it('leaves optional presence unset when the request omits it', () => {
    const { healthy, ...noHealth } = request; void healthy;
    expect('healthy' in toTriageProto('t1', noHealth)).toBe(false);
    expect(toTriageProto('t1', { ...request, metrics: [{ name: 'p99', current: 3, baseline: null }] })['metrics']).toEqual([{ name: 'p99', current: 3 }]);
  });
});

describe('loadTriageConfig gRPC selection', () => {
  it('defaults to HTTP; MSN_OPS_TRIAGE_GRPC=1 selects gRPC on the AI address', () => {
    expect(loadTriageConfig('local', {}).grpcAddr).toBeNull();
    expect(loadTriageConfig('local', { MSN_OPS_TRIAGE_GRPC: '1', MSN_INTELLIGENCE_AI_ADDR: 'ai:50051' }).grpcAddr).toBe('ai:50051');
    expect(loadTriageConfig('local', { MSN_OPS_TRIAGE_GRPC: '1', MSN_OPS_TRIAGE_GRPC_ADDR: 'ai2:1' }).grpcAddr).toBe('ai2:1');
    expect(() => loadTriageConfig('local', { MSN_OPS_TRIAGE_GRPC: 'maybe' })).toThrow(/invalid triage configuration/);
  });
});
