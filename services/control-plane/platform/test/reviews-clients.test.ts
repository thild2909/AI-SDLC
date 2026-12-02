/** gRPC clients of the reviews module against in-process fake servers built from the same protos (field mapping). */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testConfig } from '../src/config/config.js';
import { jsonToStruct, structToJson } from '../src/grpc/codec.js';
import { LOADER_OPTIONS } from '../src/grpc/proto.js';
import { GrpcCodeReviewAgentClient, GrpcPullRequestSource } from '../src/reviews/clients.js';

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const protoDir = testConfig().MSN_PROTO_DIR;
const ctor = (file: string, path: string) => {
  let cur: unknown = grpc.loadPackageDefinition(protoLoader.loadSync([file], { ...LOADER_OPTIONS, includeDirs: [protoDir] }));
  for (const p of path.split('.')) cur = (cur as Any)[p];
  return cur as grpc.ServiceClientConstructor;
};

describe('reviews gRPC clients', () => {
  const server = new grpc.Server();
  const seen: Any[] = [];
  let addr = '';
  beforeAll(async () => {
    server.addService(ctor('msn/review/v1/review.proto', 'msn.review.v1.CodeReviewService').service, {
      Review: (call: grpc.ServerUnaryCall<Any, Any>, cb: grpc.sendUnaryData<Any>) => {
        seen.push(call.request);
        if (call.request.changeSetId === 'cs_down') { cb({ code: grpc.status.UNAVAILABLE, details: 'ai down' } as grpc.ServiceError, null); return; }
        cb(null, {
          findings: [{ source: 'llm', ruleId: 'llm.correctness', severity: 'high', category: 'correctness', file: 'a.ts', line: 3, title: 't', rationale: 'r', suggestedPatch: '' }],
          checks: [{ method: 'sca', result: 'failed', examined: 2, total: 2, summary: 's', ruleSetVersion: 'advisories@x', limitations: ['offline'], findings: [{ source: 'security', ruleId: 'sca.GHSA-1', severity: 'critical', category: 'security', file: 'package.json', line: 4, title: 'x', rationale: 'y' }] }],
          llmStatus: 'completed', llmModel: 'm', llmError: '', analyzers: ['sca'], guardUsed: true,
        });
      },
      RecordFeedback: (call: grpc.ServerUnaryCall<Any, Any>, cb: grpc.sendUnaryData<Any>) => { seen.push(call.request); cb(null, { memoryId: 'mem_1', lifecycleStatus: 'candidate' }); },
    });
    server.addService(ctor('msn/tools/v1/tools.proto', 'msn.tools.v1.ToolGateway').service, {
      Invoke: (call: grpc.ServerUnaryCall<Any, Any>, cb: grpc.sendUnaryData<Any>) => {
        seen.push({ ...call.request, args: structToJson(call.request.args) });
        if (structToJson(call.request.args).number === 404) { cb(null, { ok: false, items: [], error: { code: 'ERROR_CODE_NOT_FOUND', message: 'Not Found' } }); return; }
        cb(null, { ok: true, items: [jsonToStruct({ number: 7, title: 'x' })], overflowRef: '' });
      },
      Catalog: (_c: unknown, cb: grpc.sendUnaryData<Any>) => cb(null, { tools: [] }),
      Reconcile: (_c: unknown, cb: grpc.sendUnaryData<Any>) => cb(null, {}),
    });
    const port = await new Promise<number>((res, rej) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))));
    addr = `127.0.0.1:${port}`;
  });
  afterAll(() => { server.forceShutdown(); });

  it('Review: request fields and report mapping; UNAVAILABLE → UPSTREAM_TRANSIENT', async () => {
    const c = new GrpcCodeReviewAgentClient(protoDir, addr, 5000);
    const r = await c.review({ scope: { tenantId: 't1', projectId: 'p', principal: 'human:ann' }, changeSetId: 'cs_1', revision: 2, unifiedDiff: 'diff', riskTier: 'T2', taskId: 't_1', acceptanceCriteria: ['AC-1: x'], previewUrl: 'https://staging.example.com/' });
    expect(seen.at(-1)).toMatchObject({ scope: { tenantId: 't1', role: 'AGENT_ROLE_REVIEWER' }, changeSetId: 'cs_1', revision: 2, riskTier: 'T2', taskId: 't_1', acceptanceCriteria: ['AC-1: x'], previewUrl: 'https://staging.example.com/' });
    expect(r.findings[0]).toMatchObject({ source: 'llm', ruleId: 'llm.correctness', line: 3 });
    expect(r.checks[0]).toMatchObject({ method: 'sca', result: 'failed', examined: 2, limitations: ['offline'], findings: [{ ruleId: 'sca.GHSA-1', severity: 'critical' }] });
    expect(r).toMatchObject({ llmStatus: 'completed', guardUsed: true });
    await expect(c.review({ scope: { tenantId: 't1', projectId: 'p', principal: 'x' }, changeSetId: 'cs_down', revision: 1, unifiedDiff: 'd', riskTier: 'T1' })).rejects.toMatchObject({ code: 'UPSTREAM_TRANSIENT' });
    expect(await c.recordFeedback({ scope: { tenantId: 't1', projectId: 'p', principal: 'human:ann' }, findingId: 'f', changeSetId: 'c', ruleId: 'r', category: 'style', severity: 'low', file: 'a', title: 't', reason: 'because', decidedBy: 'human:ann' })).toEqual({ memoryId: 'mem_1', lifecycleStatus: 'candidate' });
    c.close();
  });

  it('Tool Gateway Invoke: struct args/items, in-band errors', async () => {
    const s = new GrpcPullRequestSource(protoDir, addr, 5000);
    const ok = await s.invoke({ tenantId: 't1', projectId: 'p', principal: 'human:ann' }, 'pr.get', { repo: 'acme/app', number: 7 });
    expect(ok).toEqual({ ok: true, items: [{ number: 7, title: 'x' }] });
    expect(seen.at(-1)).toMatchObject({ capability: 'pr.get', args: { repo: 'acme/app', number: 7 }, scope: { tenantId: 't1' } });
    expect(await s.invoke({ tenantId: 't1', principal: 'x' }, 'pr.get', { repo: 'acme/app', number: 404 })).toMatchObject({ ok: false, errorCode: 'NOT_FOUND', errorMessage: 'Not Found' });
    // the system result PR carries the work item as task_id (gateway audit)
    await s.invoke({ tenantId: 't1', principal: 'system:platform' }, 'pr.publish_result', { repo: 'acme/app', head: 'msn/wi-1', title: 't' }, { taskId: 'wi:1' });
    expect(seen.at(-1)).toMatchObject({ capability: 'pr.publish_result', taskId: 'wi:1', scope: { principal: 'system:platform' } });
    s.close();
  });
});
