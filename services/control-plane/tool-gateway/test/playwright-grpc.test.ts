/** browser.qa over gRPC (MSN_PLAYWRIGHT_RUNNER=grpc): GrpcPlaywrightRunner against an in-process fake HarnessService.RunBrowserQa. */
import * as grpc from '@grpc/grpc-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadProto } from '../src/clients/proto.js';
import { GrpcPlaywrightRunner, HARNESS_PROTO } from '../src/connectors/playwright.js';
import { loadConfig } from '../src/config.js';
import { GatewayError } from '../src/core/errors.js';

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('GrpcPlaywrightRunner', () => {
  const seen: Array<{ req: Any; md: grpc.Metadata }> = [];
  let fail: { code: grpc.status; details: string } | null = null;
  let server: grpc.Server;
  let addr = '';
  beforeAll(async () => {
    const svc = (loadProto(HARNESS_PROTO) as Any)['msn']['harness']['v1']['HarnessService'] as grpc.ServiceClientConstructor;
    server = new grpc.Server();
    server.addService(svc.service, {
      RunBrowserQa: (call: grpc.ServerUnaryCall<Any, Any>, cb: grpc.sendUnaryData<Any>) => {
        seen.push({ req: call.request, md: call.metadata });
        if (fail) { cb({ code: fail.code, details: fail.details } as grpc.ServiceError, null); return; }
        cb(null, { results: [
          { viewport: 390, passed: false, failures: ['axe: 2 violations'], a11y_violations: 2, screenshot_ref: 'evidence:s1', console_errors: ['boom'],
            visual_diff: { check_id: 'visual', viewport: 390, status: 'not_run' }, visual_ref: 'evidence:v1' },
          { viewport: 1440, passed: true, failures: [] },
        ] });
      },
    });
    const port = await new Promise<number>((res, rej) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))));
    addr = `127.0.0.1:${port}`;
  });
  afterAll(() => server.forceShutdown());

  it('maps the request and per-viewport results', async () => {
    const r = new GrpcPlaywrightRunner(addr, 'qa-token');
    const out = await r.run({ url: 'http://app:3000/', tenantId: 't1', taskId: 'T-1', timeoutMs: 20_000, viewports: [390, 1440], a11y: false,
      steps: [{ action: 'click', selector: '#go' }] }, new AbortController().signal);
    expect(await r.health()).toBe(true);
    r.close();
    const { req, md } = seen[0]!;
    expect(req).toMatchObject({ url: 'http://app:3000/', tenant_id: 't1', task_id: 'T-1', timeout_ms: 20_000, viewports: [390, 1440], a11y: false });
    expect(req.steps[0]).toMatchObject({ action: 'click', selector: '#go' });
    expect(md.get('authorization')).toEqual(['Bearer qa-token']);
    expect(out[0]).toMatchObject({ viewport: 390, passed: false, failures: ['axe: 2 violations'], a11yViolations: 2, screenshotRef: 'evidence:s1', consoleErrors: ['boom'], visualRef: 'evidence:v1' });
    expect(out[0]!.visualDiff!['passed']).toBeNull(); // unset ⇒ not_run, never a pass
    expect(out[1]).toEqual({ viewport: 1440, passed: true, failures: [] }); // a11y_violations unset stays absent
  });

  it('a11y unset is sent unset (harness default true)', async () => {
    const r = new GrpcPlaywrightRunner(addr);
    await r.run({ url: 'http://x/', tenantId: 't1', timeoutMs: 5_000 }, new AbortController().signal);
    r.close();
    const { req, md } = seen[seen.length - 1]!;
    expect(req.a11y === undefined || req.a11y === null).toBe(true);
    expect(md.get('authorization')).toEqual([]);
  });

  it.each([
    [grpc.status.FAILED_PRECONDITION, 'SANDBOX_NOT_ATTESTED: no pinned image', 'SANDBOX_NOT_ATTESTED'],
    [grpc.status.FAILED_PRECONDITION, 'no attested sandbox', 'SANDBOX_NOT_ATTESTED'],
    [grpc.status.INVALID_ARGUMENT, 'bad url', 'BAD_INPUT'],
    [grpc.status.RESOURCE_EXHAUSTED, 'BUSY: 2 runs in flight', 'BUSY'],
    [grpc.status.RESOURCE_EXHAUSTED, 'slow down', 'RATE_LIMITED'],
    [grpc.status.DEADLINE_EXCEEDED, 'too slow', 'TIMEOUT'],
    [grpc.status.UNAVAILABLE, 'driver down', 'UPSTREAM_TRANSIENT'],
  ])('maps gRPC %s (%s) to %s', async (code, details, want) => {
    fail = { code, details };
    const r = new GrpcPlaywrightRunner(addr);
    const err = await r.run({ url: 'http://x/', tenantId: 't1', timeoutMs: 5_000 }, new AbortController().signal).catch((e: unknown) => e);
    r.close();
    fail = null;
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).code).toBe(want);
  });
});

describe('MSN_PLAYWRIGHT_RUNNER config', () => {
  it('defaults to http; grpc needs the harness address', () => {
    expect(loadConfig({ MSN_ENV: 'test' }).harnessGrpc).toBeUndefined();
    expect(loadConfig({ MSN_ENV: 'test', MSN_PLAYWRIGHT_RUNNER: 'grpc', MSN_HARNESS_GRPC_ADDR: 'harness:50061', MSN_HARNESS_BROWSER_QA_TOKEN: 'tk' }).harnessGrpc)
      .toEqual({ addr: 'harness:50061', token: 'tk' });
    expect(() => loadConfig({ MSN_ENV: 'test', MSN_PLAYWRIGHT_RUNNER: 'grpc' })).toThrow(/MSN_HARNESS_GRPC_ADDR/);
  });
});
