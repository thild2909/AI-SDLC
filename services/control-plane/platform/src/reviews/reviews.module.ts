/**
 * Nest wiring of Code & Reviews: ReviewService, the Code Review Agent client (REVIEW_AGENT token) and the Tool Gateway
 * PR source (REVIEW_PRS token) — both overridable in tests —, the REST controller (/v1/reviews/...), the tRPC registry
 * hook and the in-process `evidence.created` hook that turns a harness `workspace_diff` into a change set and runs the
 * deterministic review (so G4/GD evidence exists for the task).
 */
import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, Param, Post, Query, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type pino from 'pino';
import { z } from 'zod';
import { ApiFacade, type Caller } from '../api/facade.js';
import { AllowService, CallerCtx, noRoute, parse, Roles, splitAction } from '../api/http.js';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import { HttpPreviewRunnerClient, type LivePreviewConfig } from './live-preview.js';
import type { DomainEvent } from '../events/sink.js';
import { PgEventSink } from '../events/sink.js';
import type { BlobStore } from '../evidence/blob.js';
import { EvidenceService } from '../evidence/evidence.service.js';
import { FacadeModule, LifecycleModule } from '../modules.js';
import { BLOB_STORE, LOGGER, PLATFORM_CONFIG } from '../tokens.js';
import { WorkflowService } from '../work/workflows.service.js';
import { WorkItemService } from '../work/work-items.service.js';
import { resultPullRequests } from './result-pr.js';
import { GrpcCodeReviewAgentClient, GrpcPullRequestSource, type CodeReviewAgentClient, type PullRequestSource } from './clients.js';
import { registerReviews } from './registry.js';
import { ReviewService, type ReviewActor } from './reviews.service.js';
import * as S from './schemas.js';
import { PgReviewStore } from './store.js';
import { reviewReadiness } from './readiness.js';
import { dbPreviewUrlResolver } from './preview.js';

export const REVIEW_AGENT = Symbol('REVIEW_AGENT');
export const REVIEW_PRS = Symbol('REVIEW_PRS');
const WRITE = ['member', 'lead', 'approver', 'admin'];

/** Service-token callers are agents (identity from the body); users are humans. */
export function actorOf(c: Caller, body?: unknown): ReviewActor {
  if (c.principal.kind === 'service' || c.principal.kind === 'agent') return { id: parse(S.AgentActorInput, body ?? {}).agent, kind: 'agent', roles: [] };
  return { id: c.principal.id, kind: 'human', roles: c.roles };
}

@Controller('v1/reviews')
export class ReviewsController {
  constructor(@Inject(ReviewService) private readonly s: ReviewService) {}

  @Get('change-sets') @AllowService() list(@CallerCtx() c: Caller, @Query() q: Record<string, string>) {
    return this.s.list(c.tenantId, actorOf(c), parse(S.ListChangeSetsInput, { ...q, needsMyReview: q.needsMyReview === 'true' ? true : undefined, limit: q.limit ? Number(q.limit) : undefined }));
  }
  @Post('change-sets') @HttpCode(201) @Roles(...WRITE) create(@CallerCtx() c: Caller, @Body() b: unknown) { return this.s.createManual(c.tenantId, actorOf(c), parse(S.CreateManualInput, b)); }
  @Post('ingest/harness') @HttpCode(201) @Roles(...WRITE) @AllowService() ingestHarness(@CallerCtx() c: Caller, @Body() b: unknown) {
    const a = actorOf(c, b);
    return this.s.ingestHarnessDiff(c.tenantId, `${a.kind}:${a.id}`, parse(S.IngestHarnessInput, b));
  }
  @Post('ingest/pull-request') @HttpCode(201) @Roles(...WRITE) ingestPr(@CallerCtx() c: Caller, @Body() b: unknown) { return this.s.ingestPullRequest(c.tenantId, actorOf(c), parse(S.IngestPullRequestInput, b)); }
  @Get('change-sets/:id') @AllowService() get(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: Record<string, string>) {
    return this.s.get(c.tenantId, actorOf(c), parse(S.Id, id), q.revision ? parse(z.coerce.number().int().positive(), q.revision) : undefined);
  }
  @Get('change-sets/:id/diff') @AllowService() diff(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: Record<string, string>) {
    return this.s.diff(c.tenantId, parse(S.Id, id), q.revision ? parse(z.coerce.number().int().positive(), q.revision) : undefined);
  }
  @Get('change-sets/:id/traceability') traceability(@CallerCtx() c: Caller, @Param('id') id: string) { return this.s.traceability(c.tenantId, parse(S.Id, id)); }
  @Get('change-sets/:id/security') security(@CallerCtx() c: Caller, @Param('id') id: string) { return this.s.security(c.tenantId, parse(S.Id, id)); }
  /** POST /v1/reviews/change-sets/{id}:analyze | :decide | :close | :evaluate-gates */
  @Post('change-sets/:id') @Roles(...WRITE) @AllowService() action(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    const body = (b ?? {}) as Record<string, unknown>;
    const a = actorOf(c, { agent: body.agent });
    if (action === 'analyze') return this.s.runAnalysis(c.tenantId, a, parse(S.RunAnalysisInput, { ...body, changeSetId: id }));
    if (action === 'decide') return this.s.decide(c.tenantId, a, parse(S.DecideInput, { ...body, changeSetId: id }));
    if (action === 'close' && a.kind === 'human') return this.s.close(c.tenantId, a, parse(S.CloseInput, { ...body, changeSetId: id }));
    if (action === 'evaluate-gates') return this.s.evaluateGates(c.tenantId, id, parse(S.EvaluateGatesInput, { ...body, changeSetId: id }).gates);
    return noRoute('POST', `/v1/reviews/change-sets/${raw}`);
  }
  @Post('change-sets/:id/threads') @HttpCode(201) @Roles(...WRITE) @AllowService() openThread(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) {
    const body = (b ?? {}) as Record<string, unknown>;
    return this.s.openThread(c.tenantId, actorOf(c, { agent: body.agent }), parse(S.OpenThreadInput, { ...body, changeSetId: id }));
  }
  /** POST /v1/reviews/threads/{id}:reply | :resolve | :reopen */
  @Post('threads/:id') @Roles(...WRITE) @AllowService() thread(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    const body = (b ?? {}) as Record<string, unknown>;
    const a = actorOf(c, { agent: body.agent });
    if (action === 'reply') return this.s.reply(c.tenantId, a, parse(S.ReplyInput, { ...body, threadId: id }));
    if (action === 'resolve' || action === 'reopen') return this.s.setThreadStatus(c.tenantId, a, { threadId: id, status: action === 'resolve' ? 'resolved' : 'open' });
    return noRoute('POST', `/v1/reviews/threads/${raw}`);
  }
  /** POST /v1/reviews/findings/{id}:apply | :reject — agents may apply (proposal), only humans confirm. */
  @Post('findings/:id') @Roles(...WRITE) @AllowService() finding(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    const body = (b ?? {}) as Record<string, unknown>;
    const a = actorOf(c, { agent: body.agent });
    if (action === 'apply') return this.s.applyFinding(c.tenantId, a, parse(S.ApplyFindingInput, { ...body, findingId: id }));
    if (action === 'reject' && a.kind === 'human') return this.s.rejectFinding(c.tenantId, a, parse(S.RejectFindingInput, { ...body, findingId: id }));
    return noRoute('POST', `/v1/reviews/findings/${raw}`);
  }
  /** POST /v1/reviews/change-sets/{id}/proposals/{rev}:confirm | :discard (humans only for confirm). */
  @Post('change-sets/:id/proposals/:rev') @Roles(...WRITE) proposal(@CallerCtx() c: Caller, @Param('id') id: string, @Param('rev') raw: string) {
    const { id: rev, action } = splitAction(raw);
    const input = parse(S.ProposalInput, { changeSetId: id, revision: Number(rev) });
    if (action === 'confirm') return this.s.confirmProposal(c.tenantId, actorOf(c), input);
    if (action === 'discard') return this.s.discardProposal(c.tenantId, actorOf(c), input);
    return noRoute('POST', `/v1/reviews/change-sets/${id}/proposals/${raw}`);
  }
}

/** Harness `workspace_diff` evidence → change set + deterministic analysis (async, after the recording tx commits). */
@Injectable()
export class ReviewsHooks implements OnModuleInit, OnApplicationShutdown {
  private unsubscribe?: () => void;
  private readonly pending = new Set<ReturnType<typeof setTimeout>>();
  constructor(@Inject(ReviewService) private readonly s: ReviewService, @Inject(ApiFacade) private readonly facade: ApiFacade, @Inject(PgEventSink) private readonly sink: PgEventSink,
    @Inject(LOGGER) private readonly log: pino.Logger, @Inject(REVIEW_AGENT) private readonly agent: CodeReviewAgentClient, @Inject(REVIEW_PRS) private readonly prs: PullRequestSource) {}
  onModuleInit() {
    registerReviews(this.facade, this.s);
    resultPullRequests.bind((tenantId, input) => this.s.openResultPullRequest(tenantId, input), {
      refresh: (tenantId, workItemId) => this.s.refreshResultPullRequest(tenantId, workItemId),
      merge: (tenantId, input) => this.s.mergeResultPullRequest(tenantId, input),
      preview: (tenantId, input) => this.s.prepareResultPreview(tenantId, input),
    });
    this.unsubscribe = this.sink.subscribe((e) => this.onEvent(e));
  }
  onEvent(e: DomainEvent) {
    const p = e.payload as { method?: string; subject?: { kind?: string; id?: string }; evidenceId?: string } | undefined;
    if ((e.eventType !== 'evidence.created' && e.eventType !== 'evidence.version_bumped') || p?.method !== 'workspace_diff' || !p.subject?.id) return;
    if (p.subject.kind === 'work_item') { this.scheduleWorkItem(e.tenantId, p.subject.id, p.evidenceId, 1); return; }
    if (p.subject.kind !== 'task') return;
    let done!: () => void;
    const deterministic = new Promise<void>((resolve) => { done = resolve; });
    // EvaluateGates waits for this (reviews/readiness.ts): the gate evidence must exist before the task is verified
    reviewReadiness.track(e.tenantId, p.subject.id, deterministic);
    this.schedule(e.tenantId, p.subject.id, p.evidenceId, 1, done);
  }
  /**
   * Two phases: (1) the deterministic analyzers (skipLlm) record the check evidence the gates need — fast, awaited by
   * EvaluateGates; (2) the LLM review runs afterwards and only ADDS its findings (no check evidence again: re-recording
   * the same checks would supersede the evidence a passed gate relied on and turn it stale).
   */
  private schedule(tenantId: string, taskId: string, evidenceId: string | undefined, attempt: number, done: () => void) {
    const h = setTimeout(() => {
      this.pending.delete(h);
      void (async () => {
        let changeSetId: string | undefined;
        try {
          const r = await this.s.ingestHarnessDiff(tenantId, 'system:reviews', { taskId, ...(evidenceId ? { evidenceId } : {}) });
          if (r.newRevision) {
            changeSetId = r.changeSet.changeSetId;
            await this.s.runAnalysis(tenantId, 'system:reviews', { changeSetId, skipLlm: true });
          }
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === 'NOT_FOUND' && attempt < 5) { this.schedule(tenantId, taskId, evidenceId, attempt + 1, done); return; } // recording tx not committed yet
          this.log.warn({ err: (err as Error).message, tenantId, taskId }, 'reviews: workspace diff ingestion failed');
        }
        done();
        if (changeSetId) {
          await this.s.runAnalysis(tenantId, 'system:reviews', { changeSetId, llmOnly: true })
            .catch((err: unknown) => this.log.warn({ err: (err as Error).message, tenantId, taskId }, 'reviews: LLM review failed'));
        }
      })();
    }, 200 * attempt);
    this.pending.add(h);
  }
  /** Work-item result diff (harness PublishResult) → change set `harness` / `wi:<id>` + one review analysis. */
  private scheduleWorkItem(tenantId: string, workItemId: string, evidenceId: string | undefined, attempt: number) {
    const h = setTimeout(() => {
      this.pending.delete(h);
      void (async () => {
        try {
          const r = await this.s.ingestWorkItemDiff(tenantId, 'system:reviews', { workItemId, ...(evidenceId ? { evidenceId } : {}) });
          if (r.newRevision) await this.s.runAnalysis(tenantId, 'system:reviews', { changeSetId: r.changeSet.changeSetId });
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === 'NOT_FOUND' && attempt < 5) { this.scheduleWorkItem(tenantId, workItemId, evidenceId, attempt + 1); return; } // recording tx not committed yet
          this.log.warn({ err: (err as Error).message, tenantId, workItemId }, 'reviews: work item result diff ingestion failed');
        }
      })();
    }, 200 * attempt);
    this.pending.add(h);
  }
  onApplicationShutdown() { resultPullRequests.bind(undefined); this.unsubscribe?.(); for (const h of this.pending) clearTimeout(h); this.agent.close?.(); this.prs.close?.(); }
}

/** Live preview runner settings (all-or-nothing, validated by the config schema). */
function livePreviewOf(cfg: PlatformConfig): LivePreviewConfig | undefined {
  if (!cfg.MSN_PREVIEW_RUNNER_URL || !cfg.MSN_PREVIEW_API_TOKEN || !cfg.MSN_PREVIEW_ACCESS_SECRET || !(cfg.MSN_PREVIEW_DOMAIN || cfg.MSN_PREVIEW_BASE_URL)) return undefined;
  return { client: new HttpPreviewRunnerClient(cfg.MSN_PREVIEW_RUNNER_URL, cfg.MSN_PREVIEW_API_TOKEN), domain: cfg.MSN_PREVIEW_DOMAIN ?? null,
    baseUrl: cfg.MSN_PREVIEW_BASE_URL ?? null, accessSecret: cfg.MSN_PREVIEW_ACCESS_SECRET, accessTtlSec: cfg.MSN_PREVIEW_ACCESS_TTL_MIN * 60 };
}

/** A project's name (core.projects, tenant RLS): the preview address /project/<name>/. */
function dbProjectName(db: Db) {
  return async (tenantId: string, projectId: string) => db.withTenant(tenantId, async (tx) =>
    String((await tx.query<{ name: string }>('SELECT name FROM core.projects WHERE project_id = $1', [projectId])).rows[0]?.name ?? '') || null);
}

/** Repositories connected to a project (core.repositories, tenant RLS). */
function dbRepositories(db: Db) {
  return async (tenantId: string, projectId: string) => db.withTenant(tenantId, async (tx) => (await tx.query<{ provider: string; external_ref: string; default_branch: string }>(
    'SELECT provider, external_ref, default_branch FROM core.repositories WHERE project_id = $1 ORDER BY repo_id', [projectId])).rows
    .map((r) => ({ provider: String(r.provider), externalRef: String(r.external_ref), defaultBranch: String(r.default_branch ?? '') })));
}

@Module({
  imports: [LifecycleModule, FacadeModule],
  controllers: [ReviewsController],
  providers: [
    { provide: REVIEW_AGENT, inject: [PLATFORM_CONFIG], useFactory: (c: PlatformConfig): CodeReviewAgentClient => new GrpcCodeReviewAgentClient(c.MSN_PROTO_DIR, c.MSN_REVIEW_AI_ADDR, c.MSN_REVIEW_DEADLINE_MS) },
    { provide: REVIEW_PRS, inject: [PLATFORM_CONFIG], useFactory: (c: PlatformConfig): PullRequestSource => new GrpcPullRequestSource(c.MSN_PROTO_DIR, c.MSN_REVIEW_TOOL_GATEWAY_ADDR, undefined, c.MSN_TOOL_GATEWAY_GRPC_TOKEN) },
    { provide: PgReviewStore, inject: [Db], useFactory: (db: Db) => new PgReviewStore(db) },
    {
      provide: ReviewService, inject: [PgReviewStore, EvidenceService, WorkflowService, WorkItemService, REVIEW_AGENT, REVIEW_PRS, BLOB_STORE, PgEventSink, LOGGER, PLATFORM_CONFIG, Db],
      useFactory: (store: PgReviewStore, evidence: EvidenceService, workflows: WorkflowService, workItems: WorkItemService, agent: CodeReviewAgentClient, prs: PullRequestSource, blobs: BlobStore, events: PgEventSink, log: pino.Logger, cfg: PlatformConfig, db: Db) =>
        new ReviewService({ store, evidence, workflows, workItems, agent, prs, blobs, events, logger: { warn: (m, d) => log.warn(d ?? {}, m) }, mergeMethod: cfg.MSN_RESULT_MERGE_METHOD,
          previewUrl: dbPreviewUrlResolver(db), repositories: dbRepositories(db), livePreview: livePreviewOf(cfg), projectName: dbProjectName(db) }),
    },
    ReviewsHooks,
  ],
  exports: [ReviewService, REVIEW_AGENT, REVIEW_PRS],
})
export class ReviewsModule {}
