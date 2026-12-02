/**
 * Playwright runner proxy (interface only): capability `browser.qa` is forwarded to the harness sandbox endpoint,
 * which runs Playwright inside an attested sandbox and returns per-viewport results. The gateway never runs a
 * browser itself.
 */
import * as grpc from '@grpc/grpc-js';
import { serviceCtor } from '../clients/proto.js';
import { ERROR_CODES, GatewayError, type ErrorCode } from '../core/errors.js';
import { fingerprintHash } from '../core/health.js';
import type { BackendInvocationContext, ToolBackend } from '../core/types.js';
import { need, type HttpClient } from './http.js';

export interface BrowserQaRequest {
  url: string;
  steps?: { action: 'goto' | 'click' | 'fill' | 'expect_text' | 'screenshot'; selector?: string; value?: string }[];
  viewports?: number[];
  a11y?: boolean;
  tenantId: string;
  taskId?: string;
  timeoutMs: number;
}
export interface BrowserQaResult {
  viewport: number; passed: boolean; failures: string[]; a11yViolations?: number; screenshotRef?: string; consoleErrors?: string[];
  /** optional extensions of the harness runner (trace / visual regression) */
  traceRef?: string; visualRef?: string; visualDiff?: Record<string, unknown>;
}

/** Contract between the gateway and the harness sandbox: HTTP (default) or HarnessService.RunBrowserQa (gRPC). */
export interface PlaywrightRunner {
  run(req: BrowserQaRequest, signal: AbortSignal): Promise<BrowserQaResult[]>;
  health?(): Promise<boolean>;
}

/** POST {endpoint}/v1/browser-qa → {results: BrowserQaResult[]}. 412 ⇒ the sandbox is not attested. */
export class HttpPlaywrightRunner implements PlaywrightRunner {
  constructor(private readonly endpoint: string, private readonly http: HttpClient) {}
  async run(req: BrowserQaRequest, signal: AbortSignal): Promise<BrowserQaResult[]> {
    const r = await this.http.json<{ results: BrowserQaResult[] }>(`${this.endpoint.replace(/\/+$/, '')}/v1/browser-qa`, { method: 'POST', body: req, signal, skipEgress: true },
      (res, text) => (res.status === 412 ? new GatewayError('SANDBOX_NOT_ATTESTED', `harness sandbox not attested: ${text.slice(0, 200)}`) : undefined));
    return r?.results ?? [];
  }
  async health(): Promise<boolean> {
    try { await this.http.json(`${this.endpoint.replace(/\/+$/, '')}/healthz`); return true; } catch { return false; }
  }
}

export const HARNESS_PROTO = 'msn/harness/v1/harness.proto';

/** gRPC status → gateway taxonomy (mirrors the HTTP runner: 400 / 412 / 429 / 504). A harness code prefix ("BUSY: …") wins. */
export function browserQaGrpcError(e: grpc.ServiceError): GatewayError {
  const prefix = /^([A-Z_]+):/.exec(e.details ?? '')?.[1];
  const byStatus: Partial<Record<grpc.status, ErrorCode>> = {
    [grpc.status.INVALID_ARGUMENT]: 'BAD_INPUT', [grpc.status.FAILED_PRECONDITION]: 'SANDBOX_NOT_ATTESTED', [grpc.status.RESOURCE_EXHAUSTED]: 'RATE_LIMITED',
    [grpc.status.DEADLINE_EXCEEDED]: 'TIMEOUT', [grpc.status.CANCELLED]: 'TIMEOUT', [grpc.status.PERMISSION_DENIED]: 'PERMISSION_DENIED',
    [grpc.status.UNAUTHENTICATED]: 'PERMISSION_DENIED', [grpc.status.UNAVAILABLE]: 'UPSTREAM_TRANSIENT',
  };
  const code: ErrorCode = prefix && (ERROR_CODES as readonly string[]).includes(prefix) ? (prefix as ErrorCode) : byStatus[e.code] ?? 'UPSTREAM_BROKEN';
  return new GatewayError(code, `harness browser QA: ${(e.details || e.message).slice(0, 300)}`);
}

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** HarnessService.RunBrowserQa (MSN_PLAYWRIGHT_RUNNER=grpc); bearer = the harness MSN_HARNESS_BROWSER_QA_TOKEN. */
export class GrpcPlaywrightRunner implements PlaywrightRunner {
  readonly client: grpc.Client;
  constructor(address: string, private readonly token?: string, credentials = grpc.credentials.createInsecure(), private readonly marginMs = 15_000) {
    const Ctor = serviceCtor(HARNESS_PROTO, 'msn.harness.v1.HarnessService');
    this.client = new Ctor(address, credentials);
  }
  run(req: BrowserQaRequest, signal: AbortSignal): Promise<BrowserQaResult[]> {
    const md = new grpc.Metadata();
    if (this.token) md.set('authorization', `Bearer ${this.token}`);
    const msg: Raw = {
      url: req.url, steps: (req.steps ?? []).map((s) => ({ action: s.action, selector: s.selector ?? '', value: s.value ?? '' })), viewports: req.viewports ?? [],
      tenant_id: req.tenantId, task_id: req.taskId ?? '', timeout_ms: req.timeoutMs, ...(req.a11y === undefined ? {} : { a11y: req.a11y }),
    };
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(new GatewayError('TIMEOUT', 'browser QA aborted')); return; }
      const fn = (this.client as unknown as Record<string, (r: Raw, m: grpc.Metadata, o: grpc.CallOptions, cb: (e: grpc.ServiceError | null, v: Raw) => void) => grpc.ClientUnaryCall>)['RunBrowserQa']!;
      const call = fn.call(this.client, msg, md, { deadline: Date.now() + req.timeoutMs + this.marginMs }, (err, res) => {
        signal.removeEventListener('abort', onAbort);
        if (err) { reject(browserQaGrpcError(err)); return; }
        resolve(((res?.['results'] ?? []) as Raw[]).map(fromProto));
      });
      const onAbort = () => call.cancel();
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  health(): Promise<boolean> {
    return new Promise((resolve) => this.client.waitForReady(Date.now() + 2_000, (e) => resolve(!e)));
  }
  close(): void { this.client.close(); }
}

function fromProto(r: Raw): BrowserQaResult {
  const out: BrowserQaResult = { viewport: Number(r['viewport'] ?? 0), passed: !!r['passed'], failures: (r['failures'] ?? []) as string[] };
  if (r['a11y_violations'] !== undefined && r['a11y_violations'] !== null) out.a11yViolations = Number(r['a11y_violations']);
  if (r['screenshot_ref']) out.screenshotRef = String(r['screenshot_ref']);
  if (Array.isArray(r['console_errors']) && r['console_errors'].length) out.consoleErrors = r['console_errors'] as string[];
  if (r['trace_ref']) out.traceRef = String(r['trace_ref']);
  if (r['visual_ref']) out.visualRef = String(r['visual_ref']);
  if (r['visual_diff']) {
    const v = r['visual_diff'] as Raw;
    const passed = v['passed'] === undefined || v['passed'] === null ? null : !!v['passed']; // unset ⇒ not_run (never a pass)
    out.visualDiff = { ...Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'passed' && k !== '_passed')), passed };
  }
  return out;
}

export class PlaywrightBackend implements ToolBackend {
  readonly id = 'playwright_runner';
  constructor(private readonly runner: PlaywrightRunner, private readonly endpointLabel = 'harness') {}
  async invoke(args: Record<string, unknown>, ctx: BackendInvocationContext): Promise<unknown[]> {
    const req: BrowserQaRequest = {
      url: need(args, 'url'), tenantId: ctx.tenantId, timeoutMs: ctx.timeoutMs,
      viewports: (args['viewports'] as number[] | undefined) ?? [390, 768, 1440], a11y: args['a11y'] !== false,
      ...(Array.isArray(args['steps']) ? { steps: args['steps'] as BrowserQaRequest['steps'] } : {}),
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
    };
    const results = await this.runner.run(req, ctx.signal);
    return results.map((r) => ({ ...r }));
  }
  async liveTest(): Promise<unknown[]> { return this.runner.health && (await this.runner.health()) ? [{ ok: true }] : []; }
  fingerprint(): string { return `playwright_runner@${fingerprintHash(this.endpointLabel, 1)}`; }
}
