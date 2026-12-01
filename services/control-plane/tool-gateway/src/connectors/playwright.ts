/**
 * Playwright runner proxy (interface only): capability `browser.qa` is forwarded to the harness sandbox endpoint,
 * which runs Playwright inside an attested sandbox and returns per-viewport results. The gateway never runs a
 * browser itself.
 */
import { GatewayError } from '../core/errors.js';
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
export interface BrowserQaResult { viewport: number; passed: boolean; failures: string[]; a11yViolations?: number; screenshotRef?: string; consoleErrors?: string[] }

/** Contract between the gateway and the harness sandbox (HTTP today; to be moved into harness.proto). */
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
