/**
 * Outbound clients of the reviews module:
 *  - CodeReviewAgentClient → AI service `msn.review.v1.CodeReviewService` (deterministic analyzers + LLM pass, feedback)
 *  - PullRequestSource     → Tool Gateway `msn.tools.v1.ToolGateway/Invoke` with capabilities `pr.get` / `pr.files`
 * Both are interfaces so tests inject fakes; the gRPC implementations load the repo protos at runtime.
 */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { bearerClientOptions } from '../grpc/bearer.js';
import { PlatformError } from '../common/errors.js';
import { jsonToStruct, structToJson, type ProtoStruct } from '../grpc/codec.js';
import { LOADER_OPTIONS, unary } from '../grpc/proto.js';

export interface ReviewFindingDto { source: 'analyzer' | 'llm' | 'security'; ruleId: string; severity: string; category: string; file: string; line: number; title: string; rationale: string; suggestedPatch: string }
export interface SecurityCheckDto { method: string; result: string; examined: number; total: number; summary: string; findings: ReviewFindingDto[]; ruleSetVersion: string; limitations: string[] }
export interface ReviewReportDto { findings: ReviewFindingDto[]; checks: SecurityCheckDto[]; llmStatus: string; llmModel: string; llmError: string; analyzers: string[]; guardUsed: boolean }
export interface ReviewRequestDto {
  scope: { tenantId: string; projectId: string; principal: string }; changeSetId: string; revision: number; unifiedDiff: string;
  taskId?: string; riskTier: string; skipLlm?: boolean; acceptanceCriteria?: string[]; title?: string;
  /** preview / staging URL of the change (http/https): the agent runs its DAST probes and reports a `dast` check */
  previewUrl?: string;
}
export interface FeedbackDto {
  scope: { tenantId: string; projectId: string; principal: string }; findingId: string; changeSetId: string; ruleId: string; category: string;
  severity: string; file: string; title: string; reason: string; decidedBy: string;
}
export interface CodeReviewAgentClient {
  review(req: ReviewRequestDto): Promise<ReviewReportDto>;
  recordFeedback(req: FeedbackDto): Promise<{ memoryId: string; lifecycleStatus: string }>;
  close?(): void;
}

export interface ToolInvocation { ok: boolean; items: Record<string, unknown>[]; errorCode?: string; errorMessage?: string; overflowRef?: string }
/**
 * `repo.read` serves the code browser (ReviewService.codeTree / codeFile).
 * `pr.publish_result`, `pr.reviews`, `pr.checks` and `pr.merge_result` are SYSTEM-only (principal `system:platform`): the
 * result pull request, its review / CI state and its merge (reviews/result-pr.ts, reviews/result-merge.ts).
 */
export type GatewayPrCapability = 'pr.get' | 'pr.files' | 'repo.read' | 'pr.publish_result' | 'pr.reviews' | 'pr.checks' | 'pr.merge_result';
export interface PullRequestSource {
  invoke(scope: { tenantId: string; projectId?: string; principal: string }, capability: GatewayPrCapability, args: Record<string, unknown>, opts?: { taskId?: string }): Promise<ToolInvocation>;
  close?(): void;
}

function load(protoDir: string, file: string): grpc.GrpcObject {
  const def = protoLoader.loadSync([file], { ...LOADER_OPTIONS, includeDirs: [protoDir] });
  return grpc.loadPackageDefinition(def);
}
function ctor(obj: grpc.GrpcObject, path: string): grpc.ServiceClientConstructor {
  let cur: unknown = obj;
  for (const p of path.split('.')) cur = (cur as Record<string, unknown>)?.[p];
  if (typeof cur !== 'function') throw new Error(`gRPC service ${path} not found`);
  return cur as grpc.ServiceClientConstructor;
}
/** gRPC status → platform error (the review UI shows UPSTREAM_* as retryable). */
function upstream(e: unknown, what: string): PlatformError {
  const code = (e as { code?: number }).code;
  const msg = `${what}: ${(e as Error).message}`;
  if (code === grpc.status.UNAVAILABLE) return new PlatformError('UPSTREAM_TRANSIENT', msg);
  if (code === grpc.status.DEADLINE_EXCEEDED) return new PlatformError('TIMEOUT', msg);
  if (code === grpc.status.INVALID_ARGUMENT) return new PlatformError('BAD_INPUT', msg);
  if (code === grpc.status.PERMISSION_DENIED) return new PlatformError('PERMISSION_DENIED', msg);
  return new PlatformError('UPSTREAM_BROKEN', msg);
}

const finding = (f: Record<string, unknown>): ReviewFindingDto => ({
  source: (String(f.source || 'analyzer') as ReviewFindingDto['source']), ruleId: String(f.ruleId ?? ''), severity: String(f.severity || 'info'), category: String(f.category || 'correctness'),
  file: String(f.file ?? ''), line: Number(f.line ?? 0), title: String(f.title ?? ''), rationale: String(f.rationale ?? ''), suggestedPatch: String(f.suggestedPatch ?? ''),
});

export class GrpcCodeReviewAgentClient implements CodeReviewAgentClient {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 120_000) {
    this.client = new (ctor(load(protoDir, 'msn/review/v1/review.proto'), 'msn.review.v1.CodeReviewService'))(addr, grpc.credentials.createInsecure(), { 'grpc.max_receive_message_length': 32 * 1024 * 1024, 'grpc.max_send_message_length': 32 * 1024 * 1024 });
  }
  async review(req: ReviewRequestDto): Promise<ReviewReportDto> {
    let r: Record<string, unknown>;
    try {
      r = await unary<object, Record<string, unknown>>(this.client, 'Review', {
        scope: { tenantId: req.scope.tenantId, projectId: req.scope.projectId, principal: req.scope.principal, role: 'AGENT_ROLE_REVIEWER' },
        changeSetId: req.changeSetId, revision: req.revision, unifiedDiff: req.unifiedDiff, taskId: req.taskId ?? '', riskTier: req.riskTier,
        skipLlm: !!req.skipLlm, acceptanceCriteria: req.acceptanceCriteria ?? [], title: req.title ?? '', previewUrl: req.previewUrl ?? '',
      }, this.deadlineMs);
    } catch (e) { throw upstream(e, 'code review agent'); }
    return {
      findings: ((r.findings as Record<string, unknown>[]) ?? []).map(finding),
      checks: ((r.checks as Record<string, unknown>[]) ?? []).map((c) => ({
        method: String(c.method), result: String(c.result || 'not_run'), examined: Number(c.examined ?? 0), total: Number(c.total ?? 0), summary: String(c.summary ?? ''),
        findings: ((c.findings as Record<string, unknown>[]) ?? []).map(finding), ruleSetVersion: String(c.ruleSetVersion ?? ''), limitations: ((c.limitations as string[]) ?? []).map(String),
      })),
      llmStatus: String(r.llmStatus || 'not_run'), llmModel: String(r.llmModel ?? ''), llmError: String(r.llmError ?? ''), analyzers: ((r.analyzers as string[]) ?? []).map(String), guardUsed: r.guardUsed === true,
    };
  }
  async recordFeedback(req: FeedbackDto) {
    try {
      const r = await unary<object, { memoryId?: string; lifecycleStatus?: string }>(this.client, 'RecordFeedback', { ...req, scope: { ...req.scope, role: 'AGENT_ROLE_REVIEWER' } }, 15_000);
      return { memoryId: r.memoryId ?? '', lifecycleStatus: r.lifecycleStatus ?? '' };
    } catch (e) { throw upstream(e, 'memory feedback capture'); }
  }
  close() { this.client.close(); }
}

export class GrpcPullRequestSource implements PullRequestSource {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 30_000, bearerToken?: string) {
    this.client = new (ctor(load(protoDir, 'msn/tools/v1/tools.proto'), 'msn.tools.v1.ToolGateway'))(addr, grpc.credentials.createInsecure(), bearerClientOptions(bearerToken, { 'grpc.max_receive_message_length': 32 * 1024 * 1024 }));
  }
  async invoke(scope: { tenantId: string; projectId?: string; principal: string }, capability: GatewayPrCapability, args: Record<string, unknown>, opts: { taskId?: string } = {}): Promise<ToolInvocation> {
    let r: Record<string, unknown>;
    try {
      r = await unary<object, Record<string, unknown>>(this.client, 'Invoke', {
        scope: { tenantId: scope.tenantId, projectId: scope.projectId ?? '', principal: scope.principal, role: 'AGENT_ROLE_REVIEWER' }, capability, args: jsonToStruct(args),
        ...(opts.taskId ? { taskId: opts.taskId } : {}),
      }, this.deadlineMs);
    } catch (e) { throw upstream(e, `tool gateway ${capability}`); }
    const err = r.error as { code?: string; message?: string } | undefined;
    return {
      ok: r.ok === true, items: ((r.items as ProtoStruct[]) ?? []).map((s) => structToJson(s)),
      ...(err?.message ? { errorCode: String(err.code ?? '').replace(/^ERROR_CODE_/, ''), errorMessage: err.message } : {}),
      ...(r.overflowRef ? { overflowRef: String(r.overflowRef) } : {}),
    };
  }
  close() { this.client.close(); }
}

/** Deterministic fake agent for tests / dev without the AI service. */
export class FakeCodeReviewAgent implements CodeReviewAgentClient {
  calls: ReviewRequestDto[] = [];
  feedback: FeedbackDto[] = [];
  report: (req: ReviewRequestDto) => ReviewReportDto = () => ({ findings: [], checks: [], llmStatus: 'skipped', llmModel: '', llmError: '', analyzers: [], guardUsed: true });
  failFeedback?: Error;
  async review(req: ReviewRequestDto) { this.calls.push(req); return this.report(req); }
  async recordFeedback(req: FeedbackDto) {
    this.feedback.push(req);
    if (this.failFeedback) throw this.failFeedback;
    return { memoryId: `mem_${this.feedback.length}`, lifecycleStatus: 'candidate' };
  }
}
