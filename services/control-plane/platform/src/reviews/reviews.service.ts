/**
 * ReviewService (docs/modules/reviews.md): change sets (harness workspace diff, GitHub PR, manual), revisions with
 * server-parsed files/hunks/lines, inline threads, review decisions under risk-tier approval rules, Code Review Agent
 * runs (findings + security checks), finding apply (proposal revision; Supervised ⇒ human confirmation) / reject
 * (reason → Memory Engine review feedback), and typed evidence (secret_scan, sca, sast, docs_links, api_docs_sync,
 * review) bound to the task so EvaluateGates G4 / GD pass or fail on real results. Every state change emits a
 * hash-chained event inside the same transaction.
 */
import { ulid } from 'ulid';
import { RiskTier, type EvidenceInputLike, type Gate } from '../common/contracts.js';
import { isPlatformError, PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import { sha256, systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import type { BlobStore } from '../evidence/blob.js';
import { TargetKind, evidenceProofLevel, qualifyAc, type StoredEvidence } from '../evidence/core.js';
import type { EvidenceService } from '../evidence/evidence.service.js';
import type { WorkflowService } from '../work/workflows.service.js';
import type { WorkItemService } from '../work/work-items.service.js';
import type { CodeReviewAgentClient, PullRequestSource, ReviewFindingDto } from './clients.js';
import type { PreviewUrlResolver } from './preview.js';
import { mergeSkipped, openResultPullRequest, pullRequestRefOf, previewUnavailable, type MergeResultDto, type MergeResultInput, type ResultPreviewDto, type ResultPreviewInput, type ResultPullRequestDto, type ResultPullRequestInput } from './result-pr.js';
import { mergePr, readPrChecks, readPrReviews, type CiRead, type PrRef, type PrReviewRead } from './result-merge.js';
import { ciEvidence, factsDigest, mergeEvidence, prReviewEvidence, type CiFacts, type PrReviewFacts } from '../evidence/pr-evidence.js';
import { requiredPrApprovals } from '../evidence/qa-report.js';
import { previewAccessUrl, previewPublicUrl, previewSourceOf, slugify, type LivePreviewConfig, type PreviewAddress, type RunnerPreview } from './live-preview.js';
import { applyHunks, fileText, matchesNewSide, refCandidates, repoOfChangeSet, safeRepoPath, toEntries, wholeSide, type CodeEntry, type RepoRef } from './code.js';
import { anchorExists, applySuggestedPatch, diffStats, parseUnifiedDiff, renderUnifiedDiff, type DiffFile } from './diff.js';
import { assertMayDecide, evaluateApproval, principalKey, type ApprovalState, type ReviewDecisionKind, type ReviewerKind } from './rules.js';
import type {
  AnalysisRun, ChangeSet, ChangeSetSource, ChangeSetStatus, Decision, Finding, FindingCategory, FindingSeverity, PgReviewStore, Revision, SecurityCheck, SecurityMethod, Thread,
} from './store.js';

/** Who acts. Console (tRPC) callers are humans; agents act through the service-token REST surface. */
export interface ReviewActor { id: string; kind: ReviewerKind; roles: string[] }
export const actorRef = (a: ReviewActor) => `${a.kind === 'agent' ? 'agent' : 'human'}:${a.id}`;
export type AgentMode = 'supervised' | 'autonomous';

export interface ReviewServiceDeps {
  store: PgReviewStore; evidence: EvidenceService; workflows: WorkflowService; workItems: WorkItemService;
  agent: CodeReviewAgentClient; prs?: PullRequestSource; blobs?: BlobStore; events?: EventSink; clock?: Clock;
  logger?: { warn(msg: string, data?: Record<string, unknown>): void };
  /** Merge method of the result PR when the workflow names none (MSN_RESULT_MERGE_METHOD, default squash). */
  mergeMethod?: string;
  /** Preview / staging URL of a change (reviews/preview.ts) → ReviewRequest.preview_url (DAST); absent / null ⇒ no dast check. */
  previewUrl?: PreviewUrlResolver;
  /** Repositories connected to a project (core.repositories) → where the code browser reads files from. */
  repositories?: (tenantId: string, projectId: string) => Promise<RepoRef[]>;
  /** Live preview runner (MSN_PREVIEW_RUNNER_URL …); absent ⇒ previews report "not configured". */
  livePreview?: LivePreviewConfig;
  /** a project's name: the preview path address /project/<name>/ */
  projectName?: (tenantId: string, projectId: string) => Promise<string | null>;
}

/**
 * Live preview of a change set. `canRun`: the change set has something buildable and the runner is configured;
 * `accessUrl`: a signed, short-lived link to the running app (only when ready); `externalUrl`: the project's own
 * staging / preview environment (Deployments), when one is configured.
 */
export interface PreviewStateDto {
  configured: boolean; canRun: boolean; reason: string | null; commit: string | null;
  preview: RunnerPreview | null; accessUrl: string | null; externalUrl: string | null;
}

/** Repository tree of a change set (code browser); `available: false` says why the repository cannot be read. */
export type CodeTreeDto = { available: true; repo: string; ref: string; path: string; entries: CodeEntry[] } | { available: false; reason: string };
/** Content of one file (code browser). `origin`: repo = read at `ref`; reconstructed = base + hunks; diff = the diff holds it all. */
export type CodeFileDto =
  | { available: true; path: string; content: string; binary: boolean; truncated: boolean; origin: 'repo' | 'reconstructed' | 'diff'; ref: string | null }
  | { available: false; path: string; reason: string };

/** Outcome of a result PR refresh (reviews + CI recorded as work-item evidence). */
export interface ResultPrRefresh {
  applicable: boolean; reason?: string; pr?: PrRef; tier?: RiskTier; review?: PrReviewFacts; ci?: CiFacts; mergeCommitSha?: string; mergedAt?: string;
  consoleApprovers?: string[]; evidenceIds?: { review: string | null; ci: string | null }; changeSetId?: string | null; projectId?: string;
}
const MERGE_METHODS: readonly string[] = ['squash', 'merge', 'rebase'];

export const PROOF_LEVELS_ORDER = ['P0', 'P1', 'P2', 'P3', 'P4'] as const;
type ProofLevelName = (typeof PROOF_LEVELS_ORDER)[number];
const id = (p: string) => `${p}_${ulid().toLowerCase()}`;
// iac_scan (msn_ai.review.iac): only reported when the change touches Infrastructure-as-Code; required by G4 at T3+ (migration 0052)
const SECURITY_METHODS: readonly SecurityMethod[] = ['secret_scan', 'sca', 'sast', 'iac_scan', 'docs_links', 'api_docs_sync', 'architecture_rules'];
const SEVERITIES: readonly FindingSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];
const CATEGORIES: readonly FindingCategory[] = ['correctness', 'security', 'perf', 'style', 'test'];
const OPEN_STATES: ChangeSetStatus[] = ['open', 'changes_requested', 'approved'];
const MAX_COMMENT = 20_000;

export interface ListQuery { status?: ChangeSetStatus | 'active'; projectId?: string; taskId?: string; workItemId?: string; needsMyReview?: boolean; limit?: number }

export class ReviewService {
  private readonly events: EventSink;
  private readonly clock: Clock;
  constructor(private readonly d: ReviewServiceDeps) { this.events = d.events ?? nullEventSink; this.clock = d.clock ?? systemClock; }
  private now() { return this.clock.now().toISOString(); }
  private tx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>) { return this.d.store.runInTx(tenantId, fn); }

  private async requireChangeSet(ctx: TxContext, changeSetId: string, forUpdate = false): Promise<ChangeSet> {
    const c = await this.d.store.getChangeSet(ctx, changeSetId, forUpdate);
    if (!c) throw new PlatformError('NOT_FOUND', `change set ${changeSetId} not found`);
    return c;
  }
  private emit(ctx: TxContext, c: Pick<ChangeSet, 'tenantId' | 'projectId' | 'workItemId' | 'taskId' | 'changeSetId'>, eventType: string, actor: string, payload: Record<string, unknown>) {
    return this.events.emit({
      eventType, tenantId: c.tenantId, projectId: c.projectId, ...(c.workItemId ? { workItemId: c.workItemId } : {}), ...(c.taskId ? { taskId: c.taskId } : {}),
      actor, correlationId: c.changeSetId, payload: { changeSetId: c.changeSetId, ...payload },
    }, ctx);
  }

  // ================================================================== ingest
  /** Task subject: project, tier, work item, ACs (via the evidence context resolver). */
  private async taskSubject(tenantId: string, taskId: string, ctx?: TxContext) {
    const task = await this.d.workflows.getTask(tenantId, taskId, ctx);
    const subject = await this.d.evidence.subjectForTask(tenantId, taskId);
    return { task, subject };
  }

  /**
   * Creates the change set (or a new revision when the diff changed). Same source ref ⇒ same change set; identical
   * diff ⇒ no new revision (idempotent).
   */
  private async upsertFromDiff(tenantId: string, p: {
    source: ChangeSetSource; sourceRef: string; projectId: string; workItemId: string | null; taskId: string | null; title: string; author: string; authorKind: ChangeSet['authorKind'];
    riskTier: RiskTier; unifiedDiff: string; baseCommit: string | null; headCommit: string | null; url: string | null; createdBy: string; limitations: string[];
  }): Promise<{ changeSet: ChangeSet; revision: number; created: boolean; newRevision: boolean }> {
    const files = parseUnifiedDiff(p.unifiedDiff);
    if (!files.length) throw new PlatformError('BAD_INPUT', 'the diff contains no file changes', 'EMPTY_DIFF');
    const canonical = renderUnifiedDiff(files);
    const diffSha = sha256(canonical);
    return this.tx(tenantId, async (ctx) => {
      const at = this.now();
      const existing = await this.d.store.findBySource(ctx, p.source, p.sourceRef);
      if (existing) {
        const cur = await this.d.store.getRevision(ctx, existing.changeSetId, existing.currentRevision);
        if (cur?.diffSha256 === diffSha) return { changeSet: existing, revision: existing.currentRevision, created: false, newRevision: false };
        const rev = (await this.d.store.maxRevision(ctx, existing.changeSetId)) + 1;
        await this.d.store.setRevisionStatus(ctx, existing.changeSetId, existing.currentRevision, 'superseded');
        await this.d.store.insertRevision(ctx, tenantId, this.revisionRec(existing.changeSetId, rev, 'reingest', 'active', canonical, files, p, null, at), files);
        const status: ChangeSetStatus = existing.status === 'merged' || existing.status === 'closed' ? existing.status : 'open';
        await this.d.store.updateChangeSet(ctx, existing.changeSetId, { currentRevision: rev, status, headCommit: p.headCommit, baseCommit: p.baseCommit, updatedAt: at });
        await this.emit(ctx, existing, 'review.revision_added', p.createdBy, { revision: rev, kind: 'reingest', diffSha256: diffSha, stats: diffStats(files) });
        return { changeSet: { ...existing, currentRevision: rev, status, updatedAt: at }, revision: rev, created: false, newRevision: true };
      }
      const cs: ChangeSet = {
        changeSetId: id('cs'), tenantId, projectId: p.projectId, workItemId: p.workItemId, taskId: p.taskId, title: p.title.slice(0, 300), source: p.source, sourceRef: p.sourceRef,
        author: p.author, authorKind: p.authorKind, riskTier: p.riskTier, status: 'open', currentRevision: 1, baseCommit: p.baseCommit, headCommit: p.headCommit, url: p.url,
        createdBy: p.createdBy, createdAt: at, updatedAt: at,
      };
      await this.d.store.insertChangeSet(ctx, cs);
      await this.d.store.insertRevision(ctx, tenantId, this.revisionRec(cs.changeSetId, 1, 'ingest', 'active', canonical, files, p, null, at), files);
      await this.emit(ctx, cs, 'review.change_set_created', p.createdBy, { source: p.source, sourceRef: p.sourceRef, revision: 1, diffSha256: diffSha, stats: diffStats(files), riskTier: p.riskTier });
      return { changeSet: cs, revision: 1, created: true, newRevision: true };
    });
  }

  private revisionRec(changeSetId: string, revision: number, kind: Revision['kind'], status: Revision['status'], canonical: string, files: DiffFile[], p: { baseCommit: string | null; headCommit: string | null; createdBy: string; limitations?: string[] }, findingId: string | null, at: string): Revision {
    return { changeSetId, revision, kind, status, diffSha256: sha256(canonical), unifiedDiff: canonical, stats: diffStats(files), baseCommit: p.baseCommit, headCommit: p.headCommit, findingId, limitations: p.limitations ?? [], createdBy: p.createdBy, createdAt: at };
  }

  /** Manual change set from a pasted / uploaded unified diff (optionally linked to a task). */
  async createManual(tenantId: string, actor: ReviewActor, input: { projectId?: string; taskId?: string; title: string; unifiedDiff: string; baseCommit?: string; headCommit?: string }) {
    let projectId = input.projectId; let workItemId: string | null = null; let tier: RiskTier = 'T1';
    if (input.taskId) {
      const { subject } = await this.taskSubject(tenantId, input.taskId);
      projectId = subject.projectId; workItemId = subject.workItemId; tier = subject.tier;
    }
    if (!projectId) throw new PlatformError('BAD_INPUT', 'projectId or taskId is required');
    const r = await this.upsertFromDiff(tenantId, {
      source: 'manual', sourceRef: id('man'), projectId, workItemId, taskId: input.taskId ?? null, title: input.title, author: actorRef(actor), authorKind: actor.kind,
      riskTier: tier, unifiedDiff: input.unifiedDiff, baseCommit: input.baseCommit ?? null, headCommit: input.headCommit ?? null, url: null, createdBy: actorRef(actor), limitations: [],
    });
    return r;
  }

  /**
   * Harness workspace diff: the harness records `workspace_diff` evidence (bound to the task) whose artifact is the
   * `git diff` of the task workspace in the CAS blob store. The latest one becomes the change set's current revision.
   */
  async ingestHarnessDiff(tenantId: string, actorRefStr: string, input: { taskId: string; evidenceId?: string }) {
    if (!this.d.blobs) throw new PlatformError('INTERNAL', 'no blob store configured');
    const { task, subject } = await this.taskSubject(tenantId, input.taskId);
    let ev: StoredEvidence | undefined;
    if (input.evidenceId) {
      ev = await this.d.evidence.get(tenantId, input.evidenceId);
      if (!ev || ev.method !== 'workspace_diff' || ev.subject.id !== input.taskId) throw new PlatformError('NOT_FOUND', `workspace_diff evidence ${input.evidenceId} not found for task ${input.taskId}`);
    } else {
      const bindings = await this.d.evidence.bindings(tenantId, { targetKind: TargetKind.TASK, targetId: input.taskId });
      const candidates: StoredEvidence[] = [];
      for (const b of bindings) { const e = await this.d.evidence.get(tenantId, b.evidenceId); if (e?.method === 'workspace_diff') candidates.push(e); }
      ev = candidates.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.evidenceVersion - b.evidenceVersion).pop();
      if (!ev) throw new PlatformError('NOT_FOUND', `task ${input.taskId} has no workspace_diff evidence yet (the harness records it at completion)`, 'NO_WORKSPACE_DIFF');
    }
    const art = ev.artifacts.find((a) => a.role === 'supporting') ?? ev.artifacts[0];
    if (!art) throw new PlatformError('BAD_INPUT', `workspace_diff evidence ${ev.evidenceId} has no diff artifact`);
    const text = Buffer.from(await this.d.blobs.get(tenantId, art.sha256)).toString('utf8');
    const limitations = ev.params.truncated === true ? ['workspace diff truncated by the harness (size cap)'] : [];
    const r = await this.upsertFromDiff(tenantId, {
      source: 'harness', sourceRef: `task:${input.taskId}`, projectId: subject.projectId, workItemId: subject.workItemId, taskId: input.taskId, title: task.title,
      author: `agent:${task.role ?? 'developer'}`, authorKind: 'agent', riskTier: subject.tier, unifiedDiff: text, baseCommit: ev.environment.commit ?? null, headCommit: null, url: null,
      createdBy: actorRefStr, limitations,
    });
    return { ...r, evidenceId: ev.evidenceId };
  }

  /**
   * Work-item RESULT diff: the harness PublishResult records `workspace_diff` evidence with a WORK ITEM subject (params
   * head_commit, base_commit, changed_files, branch; the diff as its supporting artifact or params.unified_diff). It
   * becomes the change set `harness` / `wi:<workItemId>` (taskId null) that the console shows as the work item's result.
   * Idempotent on the same head commit (and, as for every change set, on an identical diff).
   */
  async ingestWorkItemDiff(tenantId: string, actorRefStr: string, input: { workItemId: string; evidenceId?: string }) {
    let ev: StoredEvidence | undefined;
    if (input.evidenceId) {
      ev = await this.d.evidence.get(tenantId, input.evidenceId);
      if (!ev || ev.method !== 'workspace_diff' || ev.subject.kind !== 'work_item' || ev.subject.id !== input.workItemId) throw new PlatformError('NOT_FOUND', `workspace_diff evidence ${input.evidenceId} not found for work item ${input.workItemId}`);
    } else {
      const bindings = await this.d.evidence.bindings(tenantId, { targetKind: TargetKind.WORK_ITEM, targetId: input.workItemId });
      const candidates: StoredEvidence[] = [];
      for (const b of bindings) { const e = await this.d.evidence.get(tenantId, b.evidenceId); if (e?.method === 'workspace_diff' && e.subject.kind === 'work_item') candidates.push(e); }
      ev = candidates.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.evidenceVersion - b.evidenceVersion).pop();
      if (!ev) throw new PlatformError('NOT_FOUND', `work item ${input.workItemId} has no result workspace_diff evidence yet`, 'NO_WORKSPACE_DIFF');
    }
    const head = typeof ev.params.head_commit === 'string' && ev.params.head_commit ? ev.params.head_commit : (ev.environment.commit ?? null);
    const base = typeof ev.params.base_commit === 'string' && ev.params.base_commit ? ev.params.base_commit : null;
    const sourceRef = `wi:${input.workItemId}`;
    if (head) {
      const existing = await this.tx(tenantId, (ctx) => this.d.store.findBySource(ctx, 'harness', sourceRef));
      if (existing && existing.headCommit === head) return { changeSet: existing, revision: existing.currentRevision, created: false, newRevision: false, evidenceId: ev.evidenceId };
    }
    let text = typeof ev.params.unified_diff === 'string' ? ev.params.unified_diff : '';
    const art = ev.artifacts.find((a) => a.role === 'supporting') ?? ev.artifacts[0];
    if (art) {
      if (!this.d.blobs) throw new PlatformError('INTERNAL', 'no blob store configured');
      text = Buffer.from(await this.d.blobs.get(tenantId, art.sha256)).toString('utf8');
    }
    const wi = await this.d.workItems.get(tenantId, input.workItemId);
    const limitations = ev.params.truncated === true ? ['result diff truncated by the harness (size cap)'] : [];
    const r = await this.upsertFromDiff(tenantId, {
      source: 'harness', sourceRef, projectId: wi.projectId, workItemId: input.workItemId, taskId: null, title: `Result: ${wi.title}`,
      author: 'agent:harness', authorKind: 'agent', riskTier: wi.riskTier, unifiedDiff: text, baseCommit: base, headCommit: head, url: null, createdBy: actorRefStr, limitations,
    });
    return { ...r, evidenceId: ev.evidenceId };
  }

  /** GitHub PR through the Tool Gateway (`pr.get` + paged `pr.files`); per-file patches are reassembled into a git diff. */
  async ingestPullRequest(tenantId: string, actor: ReviewActor, input: { repo: string; number: number; projectId?: string; taskId?: string }) {
    if (!this.d.prs) throw new PlatformError('INTERNAL', 'tool gateway client not configured');
    let projectId = input.projectId; let workItemId: string | null = null; let tier: RiskTier = 'T1';
    if (input.taskId) { const { subject } = await this.taskSubject(tenantId, input.taskId); projectId = subject.projectId; workItemId = subject.workItemId; tier = subject.tier; }
    if (!projectId) throw new PlatformError('BAD_INPUT', 'projectId or taskId is required');
    const scope = { tenantId, projectId, principal: actorRef(actor) };
    const fail = (cap: string, r: { errorCode?: string; errorMessage?: string }) => new PlatformError(
      (['PERMISSION_DENIED', 'NOT_FOUND', 'BAD_INPUT', 'RATE_LIMITED', 'POLICY_DENY', 'TIMEOUT', 'UPSTREAM_TRANSIENT'].includes(r.errorCode ?? '') ? r.errorCode : 'UPSTREAM_BROKEN') as 'UPSTREAM_BROKEN',
      `${cap} failed: ${r.errorMessage ?? 'unknown error'}`);
    const pr = await this.d.prs.invoke(scope, 'pr.get', { repo: input.repo, number: input.number });
    if (!pr.ok || !pr.items[0]) throw fail('pr.get', pr);
    const meta = pr.items[0] as Record<string, unknown>;
    const parts: string[] = []; const limitations: string[] = [];
    const perPage = 30;
    for (let page = 1; page <= 100; page++) {
      const r = await this.d.prs.invoke(scope, 'pr.files', { repo: input.repo, number: input.number, page, per_page: perPage });
      if (!r.ok) throw fail('pr.files', r);
      if (r.overflowRef) limitations.push(`pr.files page ${page} exceeded the tool response budget (${r.overflowRef}); some patches may be missing`);
      for (const f of r.items) parts.push(githubFileToDiff(f, limitations));
      if (r.items.length < perPage) break;
    }
    const unifiedDiff = parts.join('');
    const login = String(meta.author ?? meta.user ?? 'unknown');
    return this.upsertFromDiff(tenantId, {
      source: 'github_pr', sourceRef: `${input.repo}#${input.number}`, projectId, workItemId, taskId: input.taskId ?? null, title: String(meta.title ?? `${input.repo}#${input.number}`),
      author: `github:${login}`, authorKind: 'external', riskTier: tier, unifiedDiff, baseCommit: (meta.base_sha as string) ?? null, headCommit: (meta.head_sha as string) ?? null,
      url: (meta.url as string) ?? null, createdBy: actorRef(actor), limitations,
    });
  }

  /**
   * SDLC stage 5: open (or reuse) the pull request of the work item's pushed result branch through the gateway and
   * record it — URL on the result change set (`harness` / `wi:<id>`, the console's Result section) + event
   * `work_item.pull_request_opened` (or `work_item.pull_request_skipped`). Never throws for gateway/policy outcomes.
   */
  async openResultPullRequest(tenantId: string, input: ResultPullRequestInput): Promise<ResultPullRequestDto> {
    const wi = await this.d.workItems.get(tenantId, input.workItemId);
    const pr = await openResultPullRequest(this.d.prs, { tenantId, projectId: wi.projectId }, input);
    await this.tx(tenantId, async (ctx) => {
      const cs = await this.d.store.findBySource(ctx, 'harness', `wi:${input.workItemId}`);
      if (pr.opened && cs && cs.url !== pr.url) await this.d.store.updateChangeSet(ctx, cs.changeSetId, { url: pr.url, updatedAt: this.now() });
      await this.events.emit({
        eventType: pr.opened ? 'work_item.pull_request_opened' : 'work_item.pull_request_skipped', tenantId, projectId: wi.projectId, workItemId: input.workItemId,
        actor: 'system:platform', correlationId: cs?.changeSetId ?? input.workItemId,
        payload: { branch: input.branch, headCommit: input.headCommit ?? null, repo: pr.repo, ...(pr.opened ? { number: pr.number, url: pr.url, state: pr.state, created: pr.created } : { reason: pr.skippedReason }), changeSetId: cs?.changeSetId ?? null },
      }, ctx);
    });
    return pr;
  }

  // ================================================================== result PR: reviews + CI (GQ) and the merge gate
  private resultChangeSet(tenantId: string, workItemId: string) {
    return this.tx(tenantId, (ctx) => this.d.store.findBySource(ctx, 'harness', `wi:${workItemId}`));
  }

  /** Records a work-item observation unless the latest one of the same method has the same facts (no version churn). */
  private async recordObservation(ctx: TxContext, tenantId: string, workItemId: string, input: EvidenceInputLike, previous: EvidenceInputLike | undefined): Promise<string | null> {
    if (previous && factsDigest(previous.links ?? []) === factsDigest(input.links ?? []) && previous.result === input.result) return null;
    const ev = await this.d.evidence.record(tenantId, input, ctx);
    // `supporting`, not proving: these observations must never turn the work item's G1/G6 results stale
    await this.d.evidence.bind(tenantId, ev.evidenceId, { kind: TargetKind.WORK_ITEM, id: workItemId }, 'supporting', ctx);
    return ev.evidenceId;
  }

  /**
   * SDLC stage 5/7: reads the result PR's human reviews + CI through the gateway and records them as work-item evidence
   * (`pr_review`, `ci_checks`, evidence/pr-evidence.ts) for GQ. Approvals = GitHub approvals on the PR head ∪ human
   * approvals of the result change set's current revision (same person counted once). A merged PR marks the change set
   * merged. No PR recorded ⇒ not applicable (nothing recorded). Gateway / GitHub errors are recorded as `not_run`.
   */
  async refreshResultPullRequest(tenantId: string, workItemId: string, opts: { pr?: PrRef; tier?: RiskTier } = {}): Promise<ResultPrRefresh> {
    const wi = await this.d.workItems.get(tenantId, workItemId);
    const tier = opts.tier ?? wi.riskTier;
    const cs = await this.resultChangeSet(tenantId, workItemId);
    const pr = opts.pr ?? pullRequestRefOf(cs?.url);
    if (!pr) return { applicable: false, reason: 'no result pull request recorded on the work item' };
    const scope = { tenantId, projectId: wi.projectId };
    const down = 'tool gateway client not configured';
    const [rv, ci] = this.d.prs
      ? await Promise.all([readPrReviews(this.d.prs, scope, pr, workItemId), readPrChecks(this.d.prs, scope, pr, workItemId)])
      : [{ state: '', headSha: '', approvals: [], staleApprovals: [], changesRequested: [], mergeCommitSha: '', mergedAt: '', error: down } as PrReviewRead, { headSha: '', status: 'none', checks: [], error: down } as CiRead];
    // human approvals / change requests recorded on the result change set in the console count too
    let extra: string[] = []; let extraChanges: string[] = [];
    if (cs) {
      const ap = evaluateApproval({ tier: cs.riskTier, author: cs.author, currentRevision: cs.currentRevision, decisions: await this.tx(tenantId, (ctx) => this.d.store.listDecisions(ctx, [cs.changeSetId])) });
      const gh = new Set(rv.approvals.map(principalKey)); const ghc = new Set(rv.changesRequested.map(principalKey));
      extra = ap.approvers.filter((a) => !gh.has(principalKey(a)));
      extraChanges = ap.changesRequestedBy.filter((a) => !ghc.has(principalKey(a)));
    }
    const review: PrReviewFacts = {
      ...pr, state: rv.state || (rv.error ? 'unknown' : 'open'), headSha: rv.headSha, approvals: [...rv.approvals, ...extra], staleApprovals: rv.staleApprovals,
      changesRequested: [...rv.changesRequested, ...extraChanges], requiredApprovals: requiredPrApprovals(tier), ...(rv.error ? { error: rv.error } : {}),
    };
    const ciFacts: CiFacts = { ...pr, headSha: ci.headSha || rv.headSha, status: ci.status, checks: ci.checks, ...(ci.error ? { error: ci.error } : {}) };
    const prev = await this.d.evidence.resultPullRequestStatus(tenantId, workItemId);
    const base = { tenantId, projectId: wi.projectId, workItemId, fetchedAt: this.now() };
    const ids = await this.tx(tenantId, async (ctx) => {
      const r = await this.recordObservation(ctx, tenantId, workItemId, prReviewEvidence(base, review), prev?.review ? prReviewEvidence(base, prev.review) : undefined);
      const c = await this.recordObservation(ctx, tenantId, workItemId, ciEvidence(base, ciFacts), prev?.ci ? ciEvidence(base, prev.ci) : undefined);
      if (cs && rv.state === 'merged' && cs.status !== 'merged' && cs.status !== 'closed') await this.d.store.updateChangeSet(ctx, cs.changeSetId, { status: 'merged', updatedAt: this.now() });
      return { review: r ?? prev?.review?.evidenceId ?? null, ci: c ?? prev?.ci?.evidenceId ?? null };
    });
    return { applicable: true, pr, tier, review, ci: ciFacts, mergeCommitSha: rv.mergeCommitSha, mergedAt: rv.mergedAt, consoleApprovers: extra, evidenceIds: ids, changeSetId: cs?.changeSetId ?? null, projectId: wi.projectId };
  }

  /**
   * The lifecycle's merge gate (WorkService.MergeResultPullRequest, wil-merge-result): refresh reviews + CI, refuse
   * unless the tier's human approvals are on the head (T2+: minReviewers), nobody requests changes, CI is neither failing
   * nor pending and the PR head is still the integrated result the release approval covered; then merge through the
   * gateway (`pr.merge_result`, squash by default — MSN_RESULT_MERGE_METHOD) — idempotent when already merged. Merged ⇒
   * `result_merge` evidence, change set → merged, event `work_item.result_merged`; refused / failed ⇒
   * `work_item.result_merge_failed` (the lifecycle escalates). No PR / no gateway ⇒ skipped.
   */
  async mergeResultPullRequest(tenantId: string, input: MergeResultInput): Promise<MergeResultDto> {
    const cs = await this.resultChangeSet(tenantId, input.workItemId);
    const fromCs = pullRequestRefOf(cs?.url);
    const pr: PrRef | undefined = input.repo && input.number
      ? { repo: input.repo, number: input.number, url: fromCs && fromCs.repo === input.repo && fromCs.number === input.number ? fromCs.url : `https://github.com/${input.repo}/pull/${input.number}` }
      : fromCs;
    if (!pr) return mergeSkipped('no result pull request recorded on the work item');
    if (!this.d.prs) return mergeSkipped('tool gateway client not configured', pr);
    const method = MERGE_METHODS.includes(input.mergeMethod ?? '') ? input.mergeMethod! : this.d.mergeMethod ?? 'squash';
    const st = await this.refreshResultPullRequest(tenantId, input.workItemId, { pr, ...(input.tier ? { tier: input.tier } : {}) });
    const rv = st.review!; const ci = st.ci!;
    const out = (o: Partial<MergeResultDto>): MergeResultDto => ({ merged: false, alreadyMerged: false, sha: '', mergedAt: '', mergeMethod: method, skipped: false, reason: '', conflict: false, number: pr.number, url: pr.url, repo: pr.repo, ...o });
    const refuse = async (reason: string, conflict: boolean) => {
      await this.tx(tenantId, (ctx) => this.events.emit({
        eventType: 'work_item.result_merge_failed', tenantId, projectId: st.projectId!, workItemId: input.workItemId, actor: 'system:platform', correlationId: st.changeSetId ?? input.workItemId,
        payload: { number: pr.number, url: pr.url, repo: pr.repo, reason, conflict, headSha: rv.headSha, changeSetId: st.changeSetId ?? null },
      }, ctx));
      return out({ reason, conflict });
    };
    const done = async (m: { alreadyMerged: boolean; sha: string; mergedAt: string; method: string }) => {
      const base = { tenantId, projectId: st.projectId!, workItemId: input.workItemId, fetchedAt: this.now() };
      await this.tx(tenantId, async (ctx) => {
        const prev = await this.d.evidence.resultPullRequestStatus(tenantId, input.workItemId);
        const evidenceId = await this.recordObservation(ctx, tenantId, input.workItemId,
          mergeEvidence(base, { ...pr, sha: m.sha, at: m.mergedAt, method: m.method, alreadyMerged: m.alreadyMerged }),
          prev?.merge ? mergeEvidence(base, prev.merge) : undefined);
        if (st.changeSetId && cs && cs.status !== 'merged' && cs.status !== 'closed') await this.d.store.updateChangeSet(ctx, st.changeSetId, { status: 'merged', updatedAt: this.now() });
        await this.events.emit({
          eventType: 'work_item.result_merged', tenantId, projectId: st.projectId!, workItemId: input.workItemId, actor: 'system:platform', correlationId: st.changeSetId ?? input.workItemId,
          payload: { number: pr.number, url: pr.url, repo: pr.repo, sha: m.sha, mergedAt: m.mergedAt, mergeMethod: m.method, alreadyMerged: m.alreadyMerged, evidenceId, changeSetId: st.changeSetId ?? null },
          idempotencyKey: `work_item.result_merged:${input.workItemId}:${pr.repo}#${pr.number}`,
        }, ctx);
      });
      return out({ merged: true, alreadyMerged: m.alreadyMerged, sha: m.sha, mergedAt: m.mergedAt, mergeMethod: m.method });
    };
    if (rv.state === 'merged') return done({ alreadyMerged: true, sha: st.mergeCommitSha ?? '', mergedAt: st.mergedAt ?? '', method });
    if (rv.error) return refuse(`pull request review status unavailable: ${rv.error}`, false);
    if (rv.state !== 'open') return refuse(`pull request #${pr.number} is ${rv.state}`, true);
    if (input.headCommit && rv.headSha && input.headCommit !== rv.headSha) {
      return refuse(`head of #${pr.number} is ${rv.headSha.slice(0, 12)}, not the approved result ${input.headCommit.slice(0, 12)}`, true);
    }
    if (rv.changesRequested.length) return refuse(`changes requested by ${rv.changesRequested.join(', ')}`, true);
    if (rv.approvals.length < rv.requiredApprovals) return refuse(`${rv.approvals.length}/${rv.requiredApprovals} human approval(s) on head ${rv.headSha.slice(0, 12)} (${st.tier})`, true);
    if (ci.error) return refuse(`CI status unavailable: ${ci.error}`, false);
    if (ci.status === 'failed' || ci.status === 'pending') {
      return refuse(`CI ${ci.status} on ${ci.headSha.slice(0, 12)} (${ci.checks.filter((c) => c.state === ci.status).map((c) => c.name).slice(0, 5).join(', ')})`, true);
    }
    const m = await mergePr(this.d.prs, { tenantId, projectId: st.projectId! }, pr, input.workItemId,
      { ...(rv.headSha ? { sha: rv.headSha } : {}), method, minApprovals: Math.max(0, rv.requiredApprovals - (st.consoleApprovers?.length ?? 0)) });
    if (!m.ok) return refuse(`pull request merge failed (${m.reason})`, m.code === 'CONFLICT');
    return done(m);
  }

  // ================================================================== read models
  async list(tenantId: string, actor: ReviewActor, q: ListQuery) {
    return this.tx(tenantId, async (ctx) => {
      const status = q.status === 'active' || (!q.status && q.needsMyReview) ? OPEN_STATES : q.status ? [q.status] : undefined;
      let rows = await this.d.store.listChangeSets(ctx, { ...(status ? { status } : {}), ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.taskId ? { taskId: q.taskId } : {}), ...(q.workItemId ? { workItemId: q.workItemId } : {}), limit: q.limit ?? 200 });
      const ids = rows.map((r) => r.changeSetId);
      const [stats, decisions, openThreads] = await Promise.all([this.d.store.revisionStats(ctx, ids), this.d.store.listDecisions(ctx, ids), this.d.store.openThreadCounts(ctx, ids)]);
      const me = principalKey(actorRef(actor));
      const items = rows.map((c) => {
        const ds = decisions.filter((x) => x.changeSetId === c.changeSetId);
        const approval = evaluateApproval({ tier: c.riskTier, author: c.author, currentRevision: c.currentRevision, decisions: ds });
        const mine = ds.filter((x) => principalKey(x.reviewer) === me && x.decision !== 'comment').pop();
        const needsMine = principalKey(c.author) !== me && OPEN_STATES.includes(c.status) && approval.state !== 'approved' && !(mine && mine.revision === c.currentRevision);
        return { ...c, stats: stats.get(c.changeSetId) ?? { files: 0, additions: 0, deletions: 0 }, approval: { state: approval.state, approvers: approval.approvers, missing: approval.missing, required: approval.required }, openThreads: openThreads.get(c.changeSetId) ?? 0, needsMyReview: needsMine };
      });
      rows = [];
      return { items: q.needsMyReview ? items.filter((i) => i.needsMyReview) : items };
    });
  }

  async get(tenantId: string, actor: ReviewActor, changeSetId: string, revision?: number) {
    return this.tx(tenantId, async (ctx) => {
      const cs = await this.requireChangeSet(ctx, changeSetId);
      const revNo = revision ?? cs.currentRevision;
      const rev = await this.d.store.getRevision(ctx, changeSetId, revNo);
      if (!rev) throw new PlatformError('NOT_FOUND', `revision ${revNo} of ${changeSetId} not found`);
      const [revisions, files, threads, decisions, findings, runs, checks] = await Promise.all([
        this.d.store.listRevisions(ctx, changeSetId), this.d.store.listFiles(ctx, changeSetId, revNo), this.d.store.listThreads(ctx, changeSetId), this.d.store.listDecisions(ctx, [changeSetId]),
        this.d.store.listFindings(ctx, changeSetId), this.d.store.listRuns(ctx, changeSetId), this.d.store.listChecks(ctx, changeSetId),
      ]);
      const approval = evaluateApproval({ tier: cs.riskTier, author: cs.author, currentRevision: cs.currentRevision, decisions });
      const { unifiedDiff: _u, ...revView } = rev;
      return {
        changeSet: cs, revision: revView, revisions, files, threads, decisions, approval, permissions: this.permissions(cs, actor, approval),
        findings: findings.filter((f) => f.revision === revNo || f.status === 'proposed'), latestRun: runs.find((r) => r.revision === revNo) ?? null, runs: runs.slice(0, 20),
        securityChecks: latestPerMethod(checks.filter((c) => c.revision === revNo)), proposals: revisions.filter((r) => r.status === 'proposed'),
      };
    });
  }

  /** What the caller may do (the console renders buttons from this; the service re-checks on every write). */
  permissions(cs: ChangeSet, actor: ReviewActor, approval: ApprovalState) {
    const closed = cs.status === 'merged' || cs.status === 'closed';
    const writer = actor.roles.some((r) => ['member', 'lead', 'approver', 'admin', 'platform-admin'].includes(r));
    let approveReason: string | null = null;
    try { assertMayDecide({ decision: 'approve', reviewer: actorRef(actor), reviewerKind: actor.kind, reviewerRoles: actor.roles, author: cs.author, tier: cs.riskTier, status: cs.status }); } catch (e) { approveReason = (e as Error).message; }
    if (!approveReason && !writer) approveReason = 'requires role member or above';
    return {
      canComment: writer && !closed, canRequestChanges: writer && !closed, canApprove: approveReason === null, approveBlockedReason: approveReason,
      canRunAnalysis: writer && !closed, canApplyFindings: writer && !closed, canConfirmProposals: writer && !closed && actor.kind === 'human', canClose: writer && !closed,
      requirement: approval.required,
    };
  }

  async diff(tenantId: string, changeSetId: string, revision?: number) {
    return this.tx(tenantId, async (ctx) => {
      const cs = await this.requireChangeSet(ctx, changeSetId);
      const rev = await this.d.store.getRevision(ctx, changeSetId, revision ?? cs.currentRevision);
      if (!rev) throw new PlatformError('NOT_FOUND', 'revision not found');
      return { changeSetId, revision: rev.revision, diffSha256: rev.diffSha256, unifiedDiff: rev.unifiedDiff };
    });
  }

  // ================================================================== code browser
  /** Repository + refs (head → base → default branch) of a change set revision, or why the code cannot be read. */
  private async codeSource(tenantId: string, actor: ReviewActor, changeSetId: string, revision?: number) {
    const { cs, rev, files } = await this.tx(tenantId, async (ctx) => {
      const cs = await this.requireChangeSet(ctx, changeSetId);
      const rev = await this.d.store.getRevision(ctx, changeSetId, revision ?? cs.currentRevision);
      if (!rev) throw new PlatformError('NOT_FOUND', 'revision not found');
      return { cs, rev, files: await this.d.store.listFiles(ctx, changeSetId, rev.revision) };
    });
    const repos = this.d.repositories ? await this.d.repositories(tenantId, cs.projectId).catch(() => []) : [];
    const where = repoOfChangeSet(cs, repos);
    const head = rev.headCommit ?? cs.headCommit; const base = rev.baseCommit ?? cs.baseCommit;
    const reason = !this.d.prs ? 'the Tool Gateway is not configured' : !where ? 'no GitHub repository is connected to this project' : null;
    const scope = { tenantId, projectId: cs.projectId, principal: actorRef(actor) };
    return { cs, files, where, reason, scope, head, base, defaultBranch: where?.defaultBranch ?? null };
  }

  /** `repo.read` at the first ref where the path exists. NOT_FOUND moves on to the next ref; other errors stop. */
  private async readAt(scope: { tenantId: string; projectId: string; principal: string }, repo: string, path: string, refs: string[]) {
    let last = 'not found at any ref';
    for (const ref of refs) {
      const r = await this.d.prs!.invoke(scope, 'repo.read', { repo, path, ref });
      if (r.ok) return { ok: true as const, ref, items: r.items };
      last = r.errorMessage ?? r.errorCode ?? 'unknown error';
      if (r.errorCode !== 'NOT_FOUND' && r.errorCode !== 'BAD_INPUT') return { ok: false as const, notFound: false, reason: `repo.read failed: ${last}` };
    }
    return { ok: false as const, notFound: true, reason: last };
  }

  async codeTree(tenantId: string, actor: ReviewActor, input: { id: string; path?: string; ref?: string; revision?: number }): Promise<CodeTreeDto> {
    const path = safeRepoPath(input.path ?? '');
    const src = await this.codeSource(tenantId, actor, input.id, input.revision);
    if (src.reason || !src.where) return { available: false, reason: src.reason ?? 'no repository' };
    const refs = refCandidates(input.ref, src.head, src.base, src.defaultBranch);
    if (!refs.length) return { available: false, reason: 'no commit or branch is known for this change set' };
    const r = await this.readAt(src.scope, src.where.repo, path, refs);
    if (!r.ok) return r.notFound && path ? { available: true, repo: src.where.repo, ref: refs[0]!, path, entries: [] } : { available: false, reason: r.reason };
    const isFile = r.items.length === 1 && r.items[0]!.type === 'file' && r.items[0]!.path === path;
    return { available: true, repo: src.where.repo, ref: r.ref, path, entries: isFile ? [] : toEntries(r.items) };
  }

  async codeFile(tenantId: string, actor: ReviewActor, input: { id: string; path: string; ref?: string; revision?: number }): Promise<CodeFileDto> {
    const path = safeRepoPath(input.path);
    if (!path) throw new PlatformError('BAD_INPUT', 'path is required');
    const src = await this.codeSource(tenantId, actor, input.id, input.revision);
    const f = src.files.find((x) => (x.newPath ?? x.oldPath) === path);
    const fromDiff = (content: string): CodeFileDto => ({ available: true, path, ...fileText(content), origin: 'diff', ref: null });
    if (f?.binary) return { available: true, path, content: '', binary: true, truncated: false, origin: 'diff', ref: null };
    if (f?.status === 'added') return fromDiff(wholeSide(f, 'new'));
    if (f?.status === 'deleted') return fromDiff(wholeSide(f, 'old'));
    if (src.reason || !src.where) return { available: false, path, reason: src.reason ?? 'no repository' };
    const fileOf = (items: Record<string, unknown>[]) => { const i = items[0]; return i && i.type === 'file' && typeof i.content === 'string' ? i.content : null; };

    if (!f) {
      const r = await this.readAt(src.scope, src.where.repo, path, refCandidates(input.ref, src.head, src.base, src.defaultBranch));
      if (!r.ok) return { available: false, path, reason: r.reason };
      const text = fileOf(r.items);
      return text === null ? { available: false, path, reason: 'not a file' } : { available: true, path, ...fileText(text), origin: 'repo', ref: r.ref };
    }
    // modified / renamed / copied: the head when it matches the diff, else base + hunks.
    if (src.head) {
      const r = await this.readAt(src.scope, src.where.repo, path, [src.head]);
      const text = r.ok ? fileOf(r.items) : null;
      if (text !== null && matchesNewSide(text, f.hunks)) return { available: true, path, ...fileText(text), origin: 'repo', ref: r.ok ? r.ref : null };
      if (!r.ok && !r.notFound) return { available: false, path, reason: r.reason };
    }
    const oldPath = f.oldPath ?? path;
    const baseRefs = refCandidates(src.base, src.defaultBranch);
    if (!baseRefs.length) return { available: false, path, reason: 'no base commit or branch is known for this change set' };
    const r = await this.readAt(src.scope, src.where.repo, oldPath, baseRefs);
    if (!r.ok) return { available: false, path, reason: r.reason };
    const old = fileOf(r.items);
    const rebuilt = old === null ? null : applyHunks(old, f.hunks);
    if (rebuilt === null) return { available: false, path, reason: `the change does not apply to ${oldPath} at ${r.ref} (the base has moved on)` };
    return { available: true, path, ...fileText(rebuilt), origin: 'reconstructed', ref: r.ref };
  }

  // ================================================================== live preview
  private async previewContext(tenantId: string, changeSetId: string) {
    const { cs, head } = await this.tx(tenantId, async (ctx) => {
      const cs = await this.requireChangeSet(ctx, changeSetId);
      const rev = await this.d.store.getRevision(ctx, changeSetId, cs.currentRevision);
      return { cs, head: rev?.headCommit ?? null };
    });
    const src = previewSourceOf(cs, head);
    const externalUrl = this.d.previewUrl ? await this.d.previewUrl(tenantId, { projectId: cs.projectId, workItemId: cs.workItemId }).catch(() => null) : null;
    return { cs, src, externalUrl, commit: src.ok ? src.source.commit : (head ?? cs.headCommit) };
  }
  /** The path address of a project's previews (path addresses configured): its name as a slug, owned by the project. */
  private async previewAddress(tenantId: string, projectId: string): Promise<PreviewAddress | undefined> {
    if (!this.d.livePreview?.baseUrl) return undefined;
    const name = this.d.projectName ? await this.d.projectName(tenantId, projectId).catch(() => null) : null;
    return { slug: slugify(name || projectId), owner: projectId };
  }
  private previewDto(lp: LivePreviewConfig | undefined, base: { src: ReturnType<typeof previewSourceOf>; externalUrl: string | null; commit: string | null; cs: { tenantId: string } }, preview: RunnerPreview | null): PreviewStateDto {
    const nowSec = Math.floor(this.clock.now().getTime() / 1000);
    return {
      configured: !!lp, canRun: !!lp && base.src.ok, reason: !lp ? 'the preview runner is not configured on this platform' : base.src.ok ? null : base.src.reason,
      commit: base.commit, preview, accessUrl: lp && preview?.status === 'ready' ? previewAccessUrl(lp, preview, nowSec, base.cs.tenantId) : null, externalUrl: base.externalUrl,
    };
  }

  async previewState(tenantId: string, _actor: ReviewActor, changeSetId: string): Promise<PreviewStateDto> {
    const lp = this.d.livePreview;
    const c = await this.previewContext(tenantId, changeSetId);
    const preview = lp && c.src.ok ? await lp.client.lookup(tenantId, changeSetId, c.src.source.commit) : null;
    return this.previewDto(lp, c, preview);
  }

  /** Preview state of a work item's result change set (`harness` / `wi:<id>`); changeSetId null ⇒ no result yet. */
  async workItemPreviewState(tenantId: string, actor: ReviewActor, workItemId: string): Promise<PreviewStateDto & { changeSetId: string | null }> {
    const cs = await this.resultChangeSet(tenantId, workItemId);
    if (!cs) {
      return { changeSetId: null, configured: !!this.d.livePreview, canRun: false, reason: 'the development result of this work item is not ready yet', commit: null, preview: null, accessUrl: null, externalUrl: null };
    }
    return { changeSetId: cs.changeSetId, ...(await this.previewState(tenantId, actor, cs.changeSetId)) };
  }

  async startPreview(tenantId: string, actor: ReviewActor, changeSetId: string): Promise<PreviewStateDto> {
    const lp = this.d.livePreview;
    if (!lp) throw new PlatformError('BAD_INPUT', 'the preview runner is not configured on this platform');
    const c = await this.previewContext(tenantId, changeSetId);
    if (!c.src.ok) throw new PlatformError('BAD_INPUT', c.src.reason);
    const preview = await lp.client.start(tenantId, changeSetId, c.src.source, await this.previewAddress(tenantId, c.cs.projectId));
    await this.tx(tenantId, (ctx) => this.emit(ctx, c.cs, 'review.preview_started', actorRef(actor), { previewId: preview.id, commit: preview.commit, status: preview.status }));
    return this.previewDto(lp, c, preview);
  }

  async stopPreview(tenantId: string, actor: ReviewActor, changeSetId: string): Promise<PreviewStateDto> {
    const lp = this.d.livePreview;
    if (!lp) throw new PlatformError('BAD_INPUT', 'the preview runner is not configured on this platform');
    const c = await this.previewContext(tenantId, changeSetId);
    const cur = c.src.ok ? await lp.client.lookup(tenantId, changeSetId, c.src.source.commit) : null;
    if (!cur) return this.previewDto(lp, c, null);
    const preview = await lp.client.stop(tenantId, cur.id);
    await this.tx(tenantId, (ctx) => this.emit(ctx, c.cs, 'review.preview_stopped', actorRef(actor), { previewId: cur.id, commit: cur.commit }));
    return this.previewDto(lp, c, preview);
  }

  /**
   * The lifecycle's preview gate (WorkService.PrepareResultPreview, wil-preview-gate): build and run the work item's
   * integrated result `headCommit` (change set `harness` / `wi:<id>`) — the console's Preview button opens the same
   * preview (same change set + commit). The result change set is recorded asynchronously after PublishResult: when it
   * does not show this head yet it is ingested now; still missing ⇒ pending (the orchestrator asks again).
   */
  async prepareResultPreview(tenantId: string, input: ResultPreviewInput): Promise<ResultPreviewDto> {
    const lp = this.d.livePreview;
    if (!lp) return previewUnavailable('the preview runner is not configured on this platform');
    const head = input.headCommit.trim();
    if (!/^[0-9a-f]{7,64}$/.test(head)) return previewUnavailable('the work item result has no head commit to build', { configured: true });
    let cs = await this.resultChangeSet(tenantId, input.workItemId);
    if (!cs || cs.headCommit !== head) {
      try { await this.ingestWorkItemDiff(tenantId, 'system:reviews', { workItemId: input.workItemId }); } catch (e) {
        if (!isPlatformError(e, 'NOT_FOUND')) throw e;
      }
      cs = await this.resultChangeSet(tenantId, input.workItemId);
    }
    if (!cs || cs.headCommit !== head) return previewUnavailable('the result change set of this commit is not recorded yet', { configured: true, pending: true, commit: head });
    const c = await this.previewContext(tenantId, cs.changeSetId);
    if (!c.src.ok) return previewUnavailable(c.src.reason, { configured: true, changeSetId: cs.changeSetId, commit: head });
    let preview = await lp.client.lookup(tenantId, cs.changeSetId, c.src.source.commit);
    // a failed build of this commit stays failed (the agents fix the code: a new commit); a stopped one (idle, runner restart) runs again
    if (input.start && (!preview || preview.status === 'stopped')) {
      preview = await lp.client.start(tenantId, cs.changeSetId, c.src.source, await this.previewAddress(tenantId, cs.projectId));
      const started = preview;
      await this.tx(tenantId, (ctx) => this.emit(ctx, cs!, 'review.preview_started', 'system:lifecycle', { previewId: started.id, commit: started.commit, status: started.status, auto: true }));
    }
    const logs = preview?.status === 'failed' ? (await lp.client.logs(tenantId, preview.id).catch(() => '')).slice(-8000) : '';
    return {
      configured: true, canRun: true, reason: '', pending: false, changeSetId: cs.changeSetId, commit: c.src.source.commit,
      previewId: preview?.id ?? '', status: preview?.status ?? '', framework: preview?.framework ?? '', error: preview?.error ?? '', logs,
      url: preview ? previewPublicUrl(lp, preview) : '',
    };
  }

  async previewLogs(tenantId: string, _actor: ReviewActor, changeSetId: string): Promise<{ logs: string }> {
    const lp = this.d.livePreview;
    if (!lp) return { logs: '' };
    const c = await this.previewContext(tenantId, changeSetId);
    const cur = c.src.ok ? await lp.client.lookup(tenantId, changeSetId, c.src.source.commit) : null;
    return { logs: cur ? await lp.client.logs(tenantId, cur.id) : '' };
  }

  // ================================================================== threads
  async openThread(tenantId: string, actor: ReviewActor, input: { changeSetId: string; revision?: number; filePath: string; line: number; side: 'old' | 'new'; body: string; findingId?: string }) {
    const body = input.body.trim();
    if (!body || body.length > MAX_COMMENT) throw new PlatformError('BAD_INPUT', `comment must be 1..${MAX_COMMENT} characters`);
    return this.tx(tenantId, async (ctx) => {
      const cs = await this.requireChangeSet(ctx, input.changeSetId);
      if (cs.status === 'merged' || cs.status === 'closed') throw new PlatformError('BAD_INPUT', `change set is ${cs.status}`);
      const revision = input.revision ?? cs.currentRevision;
      const files = await this.d.store.listFiles(ctx, cs.changeSetId, revision);
      if (!files.length) throw new PlatformError('NOT_FOUND', `revision ${revision} not found`);
      if (!anchorExists(files, input.filePath, input.line, input.side)) throw new PlatformError('BAD_INPUT', `line ${input.side}:${input.line} of ${input.filePath} is not part of revision ${revision}`, 'ANCHOR_NOT_IN_DIFF');
      const at = this.now();
      const t: Omit<Thread, 'comments'> = { threadId: id('thr'), changeSetId: cs.changeSetId, revision, filePath: input.filePath, line: input.line, side: input.side, status: 'open', findingId: input.findingId ?? null, createdBy: actorRef(actor), authorKind: actor.kind, createdAt: at, resolvedBy: null, resolvedAt: null };
      await this.d.store.insertThread(ctx, tenantId, t);
      await this.d.store.insertComment(ctx, tenantId, { commentId: id('cmt'), threadId: t.threadId, body, author: actorRef(actor), authorKind: actor.kind, createdAt: at });
      await this.d.store.updateChangeSet(ctx, cs.changeSetId, { updatedAt: at });
      await this.emit(ctx, cs, 'review.thread_opened', actorRef(actor), { threadId: t.threadId, revision, filePath: t.filePath, line: t.line, side: t.side, authorKind: actor.kind });
      return (await this.d.store.getThread(ctx, t.threadId))!;
    });
  }

  async reply(tenantId: string, actor: ReviewActor, input: { threadId: string; body: string }) {
    const body = input.body.trim();
    if (!body || body.length > MAX_COMMENT) throw new PlatformError('BAD_INPUT', `comment must be 1..${MAX_COMMENT} characters`);
    return this.tx(tenantId, async (ctx) => {
      const t = await this.d.store.getThread(ctx, input.threadId, true);
      if (!t) throw new PlatformError('NOT_FOUND', `thread ${input.threadId} not found`);
      const cs = await this.requireChangeSet(ctx, t.changeSetId);
      const at = this.now();
      const commentId = id('cmt');
      await this.d.store.insertComment(ctx, tenantId, { commentId, threadId: t.threadId, body, author: actorRef(actor), authorKind: actor.kind, createdAt: at });
      await this.emit(ctx, cs, 'review.comment_added', actorRef(actor), { threadId: t.threadId, commentId, authorKind: actor.kind });
      return (await this.d.store.getThread(ctx, t.threadId))!;
    });
  }

  async setThreadStatus(tenantId: string, actor: ReviewActor, input: { threadId: string; status: 'open' | 'resolved' }) {
    return this.tx(tenantId, async (ctx) => {
      const t = await this.d.store.getThread(ctx, input.threadId, true);
      if (!t) throw new PlatformError('NOT_FOUND', `thread ${input.threadId} not found`);
      if (t.status === input.status) return t;
      const cs = await this.requireChangeSet(ctx, t.changeSetId);
      const at = this.now();
      await this.d.store.setThreadStatus(ctx, t.threadId, input.status, input.status === 'resolved' ? actorRef(actor) : null, input.status === 'resolved' ? at : null);
      await this.emit(ctx, cs, input.status === 'resolved' ? 'review.thread_resolved' : 'review.thread_reopened', actorRef(actor), { threadId: t.threadId });
      return (await this.d.store.getThread(ctx, t.threadId))!;
    });
  }

  // ================================================================== decisions
  async decide(tenantId: string, actor: ReviewActor, input: { changeSetId: string; decision: ReviewDecisionKind; body?: string }) {
    const body = (input.body ?? '').trim();
    if (body.length > MAX_COMMENT) throw new PlatformError('BAD_INPUT', 'decision body too long');
    if (input.decision === 'request_changes' && !body) throw new PlatformError('BAD_INPUT', 'request_changes needs a reason');
    return this.tx(tenantId, async (ctx) => {
      const cs = await this.requireChangeSet(ctx, input.changeSetId, true);
      assertMayDecide({ decision: input.decision, reviewer: actorRef(actor), reviewerKind: actor.kind, reviewerRoles: actor.roles, author: cs.author, tier: cs.riskTier, status: cs.status });
      const at = this.now();
      const d: Decision = { decisionId: id('rvd'), changeSetId: cs.changeSetId, revision: cs.currentRevision, reviewer: actorRef(actor), reviewerKind: actor.kind, reviewerRoles: [...actor.roles].sort(), decision: input.decision, body, createdAt: at };
      await this.d.store.insertDecision(ctx, tenantId, d);
      const before = evaluateApproval({ tier: cs.riskTier, author: cs.author, currentRevision: cs.currentRevision, decisions: (await this.d.store.listDecisions(ctx, [cs.changeSetId])).filter((x) => x.decisionId !== d.decisionId) });
      const approval = evaluateApproval({ tier: cs.riskTier, author: cs.author, currentRevision: cs.currentRevision, decisions: await this.d.store.listDecisions(ctx, [cs.changeSetId]) });
      const status: ChangeSetStatus = approval.state === 'approved' ? 'approved' : approval.state === 'changes_requested' ? 'changes_requested' : 'open';
      await this.d.store.updateChangeSet(ctx, cs.changeSetId, { status, updatedAt: at });
      await this.emit(ctx, cs, 'review.decision_recorded', actorRef(actor), { decisionId: d.decisionId, decision: d.decision, revision: d.revision, state: approval.state, approvers: approval.approvers });
      let evidenceId: string | null = null;
      if (approval.state === 'approved' && before.state !== 'approved') {
        await this.emit(ctx, cs, 'review.change_set_approved', actorRef(actor), { revision: cs.currentRevision, approvers: approval.approvers, tier: cs.riskTier });
        evidenceId = await this.recordReviewEvidence(ctx, cs, approval);
      }
      return { decision: d, approval, status, evidenceId };
    });
  }

  /** A satisfied human review is evidence too (method `review`, authority human_review), bound to the task. */
  private async recordReviewEvidence(ctx: TxContext, cs: ChangeSet, approval: ApprovalState): Promise<string | null> {
    if (!cs.taskId) return null;
    const rev = await this.d.store.getRevision(ctx, cs.changeSetId, cs.currentRevision);
    const ev = await this.d.evidence.record(cs.tenantId, {
      tenantId: cs.tenantId, projectId: cs.projectId, subject: { kind: 'task', id: cs.taskId }, operation: 'review.code_review', method: 'review',
      params: { check_scope: 'task', task_id: cs.taskId, change_set_id: cs.changeSetId }, result: 'passed', confidence: 'observed', authority: 'human_review',
      environment: { ...(cs.headCommit ? { commit: cs.headCommit } : {}), runner: 'msn-platform:reviews' },
      links: [`change_set:${cs.changeSetId}@r${cs.currentRevision}`, `diff:sha256:${rev?.diffSha256 ?? ''}`, ...approval.approvers.map((a) => `approver:${a}`)],
      producer: { principal: approval.approvers.join(',') || 'human' }, summary: `code review approved (${cs.riskTier}) by ${approval.approvers.join(', ')}`,
    }, ctx);
    await this.d.evidence.bind(cs.tenantId, ev.evidenceId, { kind: TargetKind.TASK, id: cs.taskId }, 'verification', ctx);
    return ev.evidenceId;
  }

  async close(tenantId: string, actor: ReviewActor, input: { changeSetId: string; status: 'merged' | 'closed'; reason?: string }) {
    return this.tx(tenantId, async (ctx) => {
      const cs = await this.requireChangeSet(ctx, input.changeSetId, true);
      if (cs.status === 'merged' || cs.status === 'closed') throw new PlatformError('BAD_INPUT', `change set already ${cs.status}`);
      if (input.status === 'merged' && cs.status !== 'approved') throw new PlatformError('BAD_INPUT', 'only an approved change set can be marked merged', 'NOT_APPROVED');
      const at = this.now();
      await this.d.store.updateChangeSet(ctx, cs.changeSetId, { status: input.status, updatedAt: at });
      await this.emit(ctx, cs, 'review.change_set_closed', actorRef(actor), { status: input.status, reason: input.reason ?? null });
      return { ...cs, status: input.status, updatedAt: at };
    });
  }

  // ================================================================== Code Review Agent
  /**
   * Runs the Code Review Agent on the current revision: stores findings and security checks, records typed evidence
   * for each check (bound to the task as proof, so G4/GD can pass or fail on it). Agent unreachable ⇒ a failed run
   * is stored and NO evidence is written (not_run never becomes passed).
   */
  async runAnalysis(tenantId: string, actor: ReviewActor | string, input: { changeSetId: string; skipLlm?: boolean; llmOnly?: boolean }) {
    const who = typeof actor === 'string' ? actor : actorRef(actor);
    const { cs, rev } = await this.tx(tenantId, async (ctx) => {
      const c = await this.requireChangeSet(ctx, input.changeSetId);
      const r = await this.d.store.getRevision(ctx, c.changeSetId, c.currentRevision);
      if (!r) throw new PlatformError('NOT_FOUND', 'current revision missing');
      return { cs: c, rev: r };
    });
    let acs: string[] = [];
    if (cs.taskId) {
      const s = await this.d.evidence.subjectForTask(tenantId, cs.taskId).catch(() => undefined);
      acs = (s?.acceptanceCriteria ?? []).map((a) => `${a.acId}: ${a.statement}`);
    }
    // the deterministic pass carries the DAST probe (the llm-only supplement does not re-probe)
    const previewUrl = !input.llmOnly && this.d.previewUrl ? await this.d.previewUrl(tenantId, { projectId: cs.projectId, workItemId: cs.workItemId }).catch(() => null) : null;
    const startedAt = this.now();
    let report: Awaited<ReturnType<CodeReviewAgentClient['review']>> | undefined; let error: string | null = null;
    try {
      report = await this.d.agent.review({
        scope: { tenantId, projectId: cs.projectId, principal: who }, changeSetId: cs.changeSetId, revision: rev.revision, unifiedDiff: rev.unifiedDiff,
        ...(cs.taskId ? { taskId: cs.taskId } : {}), riskTier: cs.riskTier, skipLlm: !!input.skipLlm, acceptanceCriteria: acs, title: cs.title,
        ...(previewUrl ? { previewUrl } : {}),
      });
    } catch (e) { error = (e as Error).message; }
    return this.tx(tenantId, async (ctx) => {
      const completedAt = this.now();
      const files = await this.d.store.listFiles(ctx, cs.changeSetId, rev.revision);
      const run: AnalysisRun = {
        runId: id('rvr'), changeSetId: cs.changeSetId, revision: rev.revision, status: report ? 'completed' : 'failed', llmStatus: report ? normLlm(report.llmStatus) : 'not_run',
        analyzers: report?.analyzers ?? [], error: error ?? (report?.llmError ? `llm: ${report.llmError}` : null), requestedBy: who, startedAt, completedAt,
        summary: {},
      };
      const findings: Finding[] = []; const checks: SecurityCheck[] = [];
      // llmOnly: supplement of a deterministic run on the same revision (ReviewsHooks phase 2) — only the LLM findings
      // are new; analyzer findings and check evidence were stored by phase 1
      if (report) {
        for (const f of report.findings) if (!input.llmOnly || f.source === 'llm') findings.push(this.toFinding(run, f, files));
        if (!input.llmOnly) for (const c of report.checks) for (const f of c.findings) findings.push(this.toFinding(run, { ...f, source: 'security' }, files));
      }
      run.summary = {
        findings: findings.length, bySeverity: Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length])),
        checks: Object.fromEntries((report?.checks ?? []).map((c) => [c.method, c.result])), guardUsed: report?.guardUsed ?? false, llmModel: report?.llmModel ?? null,
      };
      await this.d.store.insertRun(ctx, tenantId, run);
      for (const f of findings) await this.d.store.insertFinding(ctx, tenantId, f);
      if (report && !input.llmOnly) {
        for (const c of report.checks) {
          if (!SECURITY_METHODS.includes(c.method as SecurityMethod)) continue;
          checks.push(await this.recordCheckEvidence(ctx, cs, rev, run, c));
        }
      }
      await this.emit(ctx, cs, report ? 'review.analysis_completed' : 'review.analysis_failed', who, { runId: run.runId, revision: rev.revision, findings: findings.length, llmStatus: run.llmStatus, error: run.error, checks: checks.map((c) => ({ method: c.method, result: c.result, evidenceId: c.evidenceId })) });
      return { run, findings, checks };
    });
  }

  private toFinding(run: AnalysisRun, f: ReviewFindingDto, files: DiffFile[]): Finding {
    const severity = (SEVERITIES as readonly string[]).includes(f.severity) ? f.severity as FindingSeverity : 'info';
    const category = (CATEGORIES as readonly string[]).includes(f.category) ? f.category as FindingCategory : 'correctness';
    // anchors that are not in the diff are kept file-level (the LLM may cite a line outside the hunks)
    const line = f.line > 0 && anchorExists(files, f.file, f.line, 'new') ? f.line : null;
    return {
      findingId: id('rvf'), changeSetId: run.changeSetId, revision: run.revision, runId: run.runId, source: f.source, ruleId: f.ruleId.slice(0, 120) || 'unspecified', severity, category,
      filePath: f.file.slice(0, 1000) || '(change)', line, title: f.title.slice(0, 300) || f.ruleId, rationale: f.rationale.slice(0, 8000), suggestedPatch: f.suggestedPatch ? f.suggestedPatch.slice(0, 200_000) : null,
      status: 'open', proposalRevision: null, decidedBy: null, decidedAt: null, rejectionReason: null, memoryRef: null, createdAt: run.completedAt,
    };
  }

  /** One typed evidence record per check (lineage = task + method, so a re-run supersedes the previous result). */
  private async recordCheckEvidence(ctx: TxContext, cs: ChangeSet, rev: Revision, run: AnalysisRun, c: { method: string; result: string; examined: number; total: number; summary: string; findings: ReviewFindingDto[]; ruleSetVersion: string; limitations: string[] }): Promise<SecurityCheck> {
    const result = (['passed', 'failed', 'skipped', 'not_run', 'blocked'].includes(c.result) ? c.result : 'not_run') as SecurityCheck['result'];
    const blocking = c.findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length;
    const subject = cs.taskId ? { kind: 'task', id: cs.taskId } : { kind: 'change_set', id: cs.changeSetId };
    const ev = await this.d.evidence.record(cs.tenantId, {
      tenantId: cs.tenantId, projectId: cs.projectId, subject, operation: `review.${c.method}`, method: c.method,
      // check_id: the same id a harness contract would list as a required check (EvaluateGates answers check ids from it)
      params: cs.taskId ? { check_scope: 'task', task_id: cs.taskId, check_id: c.method } : { check_scope: 'change_set', change_set_id: cs.changeSetId, check_id: c.method },
      result, confidence: 'observed', authority: 'our_run',
      environment: { ...(cs.headCommit ?? rev.baseCommit ? { commit: (cs.headCommit ?? rev.baseCommit)! } : {}), runner: 'msn-ai:code-review' },
      coverage: { status: c.limitations.length ? 'partial' : 'complete', examined: c.examined, total: c.total },
      limitations: c.limitations.map((m, i) => ({ code: `REVIEW_${c.method.toUpperCase()}_${i + 1}`, message: m.slice(0, 500) })),
      links: [`change_set:${cs.changeSetId}@r${rev.revision}`, `diff:sha256:${rev.diffSha256}`, `analysis_run:${run.runId}`, ...(c.ruleSetVersion ? [`rules:${c.ruleSetVersion}`] : [])],
      producer: { principal: 'agent:reviewer', agentRunId: run.runId },
      summary: `${c.method} ${result}: ${c.findings.length} finding(s), ${blocking} critical/high; ${c.summary}`.slice(0, 2000),
    }, ctx);
    if (cs.taskId) await this.d.evidence.bind(cs.tenantId, ev.evidenceId, { kind: TargetKind.TASK, id: cs.taskId }, 'proof', ctx);
    const check: SecurityCheck = {
      checkId: id('rvc'), changeSetId: cs.changeSetId, revision: rev.revision, runId: run.runId, method: c.method as SecurityMethod, result, evidenceId: ev.evidenceId, evidenceVersion: ev.evidenceVersion,
      boundToTask: cs.taskId, examined: c.examined, total: c.total, findingsCount: c.findings.length, summary: c.summary.slice(0, 2000),
      details: { ruleSetVersion: c.ruleSetVersion, limitations: c.limitations, blocking }, createdAt: run.completedAt,
    };
    await this.d.store.insertCheck(ctx, cs.tenantId, check);
    return check;
  }

  /** Evaluate G4 (security) and GD (docs) for the change set's task with the evidence the review recorded. */
  async evaluateGates(tenantId: string, changeSetId: string, gates: Gate[] = ['G4', 'GD']) {
    const cs = await this.tx(tenantId, (ctx) => this.requireChangeSet(ctx, changeSetId));
    if (!cs.taskId) throw new PlatformError('BAD_INPUT', 'change set is not linked to a task; gates are evaluated per task', 'NO_TASK');
    return this.d.evidence.evaluateGates(tenantId, { taskId: cs.taskId }, { gates });
  }

  // ================================================================== findings: apply / confirm / reject
  /**
   * Apply a finding's suggested patch → a NEW revision recorded as a proposal. It becomes the current revision only
   * when a human confirms: immediately when a human applies with `confirm` (the console's confirmation dialog), or
   * later via confirmProposal. An agent in Autonomous mode may self-confirm only for T0–T1; Supervised always waits.
   */
  async applyFinding(tenantId: string, actor: ReviewActor, input: { findingId: string; mode: AgentMode; confirm?: boolean }) {
    return this.tx(tenantId, async (ctx) => {
      const f = await this.d.store.getFinding(ctx, input.findingId, true);
      if (!f) throw new PlatformError('NOT_FOUND', `finding ${input.findingId} not found`);
      if (f.status !== 'open') throw new PlatformError('BAD_INPUT', `finding is ${f.status}`, 'FINDING_DECIDED');
      if (!f.suggestedPatch) throw new PlatformError('BAD_INPUT', 'finding has no suggested patch', 'NO_PATCH');
      const cs = await this.requireChangeSet(ctx, f.changeSetId, true);
      if (cs.status === 'merged' || cs.status === 'closed') throw new PlatformError('BAD_INPUT', `change set is ${cs.status}`);
      if (f.revision !== cs.currentRevision) throw new PlatformError('BUSY', `finding was raised on revision ${f.revision}; current is ${cs.currentRevision} — re-run the analysis`, 'STALE_FINDING');
      const files = await this.d.store.listFiles(ctx, cs.changeSetId, cs.currentRevision);
      const applied = applySuggestedPatch(files, f.suggestedPatch);
      const canonical = renderUnifiedDiff(applied.files);
      const rev = (await this.d.store.maxRevision(ctx, cs.changeSetId)) + 1;
      const at = this.now();
      const cur = await this.d.store.getRevision(ctx, cs.changeSetId, cs.currentRevision);
      await this.d.store.insertRevision(ctx, tenantId, this.revisionRec(cs.changeSetId, rev, 'proposal', 'proposed', canonical, applied.files, { baseCommit: cur?.baseCommit ?? null, headCommit: null, createdBy: actorRef(actor) }, f.findingId, at), applied.files);
      await this.d.store.updateFinding(ctx, { ...f, status: 'proposed', proposalRevision: rev, decidedBy: actorRef(actor), decidedAt: at });
      await this.emit(ctx, cs, 'review.finding_apply_proposed', actorRef(actor), { findingId: f.findingId, proposalRevision: rev, path: applied.path, mode: input.mode, actorKind: actor.kind });
      const autoConfirm = actor.kind === 'human' ? !!input.confirm : input.mode === 'autonomous' && !RiskTierAtLeastT2(cs.riskTier);
      if (autoConfirm) return { ...(await this.promote(ctx, cs, rev, actor)), findingId: f.findingId, proposalRevision: rev, confirmed: true };
      return { findingId: f.findingId, proposalRevision: rev, confirmed: false, awaiting: 'human confirmation (Supervised mode or T2+)' };
    });
  }

  private async promote(ctx: TxContext, cs: ChangeSet, rev: number, actor: ReviewActor) {
    const r = await this.d.store.getRevision(ctx, cs.changeSetId, rev);
    if (!r || r.status !== 'proposed') throw new PlatformError('BAD_INPUT', `revision ${rev} is not a pending proposal`);
    const at = this.now();
    await this.d.store.setRevisionStatus(ctx, cs.changeSetId, cs.currentRevision, 'superseded');
    await this.d.store.setRevisionStatus(ctx, cs.changeSetId, rev, 'active');
    // a new revision invalidates approvals given on the previous one (rules count only current-revision approvals)
    const status: ChangeSetStatus = cs.status === 'changes_requested' ? 'changes_requested' : 'open';
    await this.d.store.updateChangeSet(ctx, cs.changeSetId, { currentRevision: rev, status, updatedAt: at });
    if (r.findingId) {
      const f = await this.d.store.getFinding(ctx, r.findingId, true);
      if (f) await this.d.store.updateFinding(ctx, { ...f, status: 'applied', decidedBy: actorRef(actor), decidedAt: at });
    }
    await this.emit(ctx, cs, 'review.proposal_confirmed', actorRef(actor), { revision: rev, findingId: r.findingId, previousRevision: cs.currentRevision });
    return { changeSetId: cs.changeSetId, currentRevision: rev };
  }

  async confirmProposal(tenantId: string, actor: ReviewActor, input: { changeSetId: string; revision: number }) {
    if (actor.kind !== 'human') throw new PlatformError('PERMISSION_DENIED', 'only a human can confirm a proposed revision', 'HUMAN_CONFIRMATION_REQUIRED');
    return this.tx(tenantId, async (ctx) => {
      const cs = await this.requireChangeSet(ctx, input.changeSetId, true);
      const r = await this.d.store.getRevision(ctx, cs.changeSetId, input.revision);
      if (!r || r.status !== 'proposed') throw new PlatformError('BAD_INPUT', `revision ${input.revision} is not a pending proposal`);
      const proposedOn = r.revision; // proposals made on an older revision can no longer be confirmed
      const f = r.findingId ? await this.d.store.getFinding(ctx, r.findingId) : undefined;
      if (f && f.revision !== cs.currentRevision) throw new PlatformError('BUSY', `proposal ${proposedOn} was made on revision ${f.revision}; current is ${cs.currentRevision}`, 'STALE_PROPOSAL');
      return this.promote(ctx, cs, input.revision, actor);
    });
  }

  async discardProposal(tenantId: string, actor: ReviewActor, input: { changeSetId: string; revision: number }) {
    return this.tx(tenantId, async (ctx) => {
      const cs = await this.requireChangeSet(ctx, input.changeSetId, true);
      const r = await this.d.store.getRevision(ctx, cs.changeSetId, input.revision);
      if (!r || r.status !== 'proposed') throw new PlatformError('BAD_INPUT', `revision ${input.revision} is not a pending proposal`);
      await this.d.store.setRevisionStatus(ctx, cs.changeSetId, r.revision, 'discarded');
      if (r.findingId) {
        const f = await this.d.store.getFinding(ctx, r.findingId, true);
        if (f) await this.d.store.updateFinding(ctx, { ...f, status: 'open', proposalRevision: null, decidedBy: null, decidedAt: null });
      }
      await this.emit(ctx, cs, 'review.proposal_discarded', actorRef(actor), { revision: r.revision, findingId: r.findingId });
      return { changeSetId: cs.changeSetId, discarded: r.revision };
    });
  }

  /** Reject with a reason; the reason is captured as review feedback in the Memory Engine (best effort, recorded either way). */
  async rejectFinding(tenantId: string, actor: ReviewActor, input: { findingId: string; reason: string }) {
    const reason = input.reason.trim();
    if (reason.length < 3 || reason.length > 2000) throw new PlatformError('BAD_INPUT', 'a rejection reason (3..2000 characters) is required');
    const { f, cs } = await this.tx(tenantId, async (ctx) => {
      const x = await this.d.store.getFinding(ctx, input.findingId);
      if (!x) throw new PlatformError('NOT_FOUND', `finding ${input.findingId} not found`);
      if (x.status !== 'open') throw new PlatformError('BAD_INPUT', `finding is ${x.status}`, 'FINDING_DECIDED');
      return { f: x, cs: await this.requireChangeSet(ctx, x.changeSetId) };
    });
    let memoryRef: string | null = null; let memoryError: string | null = null;
    try {
      const m = await this.d.agent.recordFeedback({
        scope: { tenantId, projectId: cs.projectId, principal: actorRef(actor) }, findingId: f.findingId, changeSetId: cs.changeSetId, ruleId: f.ruleId, category: f.category,
        severity: f.severity, file: f.filePath, title: f.title, reason, decidedBy: actorRef(actor),
      });
      memoryRef = m.memoryId || null;
    } catch (e) { memoryError = (e as Error).message; this.d.logger?.warn('review feedback capture failed', { findingId: f.findingId, error: memoryError }); }
    return this.tx(tenantId, async (ctx) => {
      const cur = await this.d.store.getFinding(ctx, f.findingId, true);
      if (!cur || cur.status !== 'open') throw new PlatformError('BUSY', 'finding changed concurrently');
      const at = this.now();
      const next = { ...cur, status: 'rejected' as const, decidedBy: actorRef(actor), decidedAt: at, rejectionReason: reason, memoryRef };
      await this.d.store.updateFinding(ctx, next);
      await this.emit(ctx, cs, 'review.finding_rejected', actorRef(actor), { findingId: f.findingId, ruleId: f.ruleId, memoryRef, memoryError });
      return { ...next, memoryError };
    });
  }

  // ================================================================== traceability + security
  /**
   * AC × proof-level matrix for the change set's task (reusing the evidence bundle: per-AC proof computed by the
   * evidence module) + every evidence item bound to each AC + the security/docs checks and gates G4/GD.
   */
  async traceability(tenantId: string, changeSetId: string) {
    const cs = await this.tx(tenantId, (ctx) => this.requireChangeSet(ctx, changeSetId));
    if (!cs.taskId) return { changeSetId, taskId: null, specId: null, tier: cs.riskTier, levels: PROOF_LEVELS_ORDER, rows: [], gates: {}, overallStatus: null as string | null, reasons: ['change set is not linked to a task'] };
    const bundle = await this.d.evidence.bundle(tenantId, cs.taskId);
    const subject = await this.d.evidence.subjectForTask(tenantId, cs.taskId);
    const rows = [];
    for (const ac of bundle.acceptanceCriteria) {
      const statement = subject.acceptanceCriteria.find((a) => a.acId === ac.id)?.statement ?? null;
      const evidence: { evidenceId: string; method: string; result: string; authority: string; confidence: string; proofLevel: ProofLevelName; createdAt: string; version: number }[] = [];
      for (const eid of ac.evidenceIds) {
        const e = await this.d.evidence.get(tenantId, eid);
        if (!e) continue;
        const level = evidenceProofLevel(e) as ProofLevelName;
        evidence.push({ evidenceId: e.evidenceId, method: e.method, result: e.result, authority: e.authority, confidence: e.confidence, proofLevel: level, createdAt: e.createdAt, version: e.evidenceVersion });
      }
      const cells = Object.fromEntries(PROOF_LEVELS_ORDER.map((l) => [l, evidence.filter((e) => e.proofLevel === l).map((e) => e.evidenceId)]));
      rows.push({ acId: ac.id, statement, target: subject.specId ? qualifyAc(subject.specId, ac.id) : ac.id, result: ac.result, proofLevel: ac.proofLevel, requiredProofLevel: ac.requiredProofLevel, cells, evidence, reasons: ac.reasons });
    }
    return {
      changeSetId, taskId: cs.taskId, specId: subject.specId ?? null, tier: subject.tier, levels: PROOF_LEVELS_ORDER, rows,
      gates: Object.fromEntries(Object.entries(bundle.qualityGates).map(([g, v]) => [g, { status: v?.status ?? 'missing', reasons: v?.reasons ?? [], evidenceIds: v?.evidenceIds ?? [] }])),
      overallStatus: bundle.overallStatus as string | null, reasons: bundle.reasons,
    };
  }

  async security(tenantId: string, changeSetId: string) {
    return this.tx(tenantId, async (ctx) => {
      const cs = await this.requireChangeSet(ctx, changeSetId);
      const checks = await this.d.store.listChecks(ctx, changeSetId);
      const findings = (await this.d.store.listFindings(ctx, changeSetId)).filter((f) => f.source === 'security' && f.revision === cs.currentRevision);
      const current = latestPerMethod(checks.filter((c) => c.revision === cs.currentRevision));
      const required = { G4: ['sast', 'sca', 'secret_scan', ...(RiskTier.options.indexOf(cs.riskTier) >= RiskTier.options.indexOf('T3') ? ['iac_scan'] : [])], GD: ['docs_links', 'api_docs_sync'] };
      const missing = [...required.G4, ...required.GD].filter((m) => !current.some((c) => c.method === m));
      return { changeSetId, revision: cs.currentRevision, taskId: cs.taskId, checks: current, history: checks.slice(0, 50), findings, required, missing };
    });
  }
}

function RiskTierAtLeastT2(t: RiskTier) { return RiskTier.options.indexOf(t) >= RiskTier.options.indexOf('T2'); }
const normLlm = (s: string): AnalysisRun['llmStatus'] => (['completed', 'skipped', 'failed'].includes(s) ? s as AnalysisRun['llmStatus'] : 'not_run');
function latestPerMethod(checks: SecurityCheck[]): SecurityCheck[] {
  const m = new Map<string, SecurityCheck>();
  for (const c of [...checks].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.checkId.localeCompare(b.checkId))) m.set(c.method, c);
  return SECURITY_METHODS.flatMap((x) => (m.get(x) ? [m.get(x)!] : []));
}

/** One GitHub `pulls/{n}/files` entry → a git-style file diff (patch text is DATA from GitHub). */
export function githubFileToDiff(f: Record<string, unknown>, limitations: string[]): string {
  const path = String(f.filename ?? f.path ?? '');
  if (!path) return '';
  const prev = f.previous_filename ? String(f.previous_filename) : path;
  const status = String(f.status ?? 'modified');
  const head = [`diff --git a/${prev} b/${path}`];
  if (status === 'added') head.push('new file mode 100644');
  if (status === 'removed') head.push('deleted file mode 100644');
  if (status === 'renamed' && prev !== path) head.push(`rename from ${prev}`, `rename to ${path}`);
  const patch = typeof f.patch === 'string' ? f.patch : '';
  if (!patch) {
    if (Number(f.changes ?? 0) > 0) { head.push(`Binary files a/${prev} and b/${path} differ`); limitations.push(`${path}: no patch from GitHub (binary or too large)`); }
    return `${head.join('\n')}\n`;
  }
  head.push(`--- ${status === 'added' ? '/dev/null' : `a/${prev}`}`, `+++ ${status === 'removed' ? '/dev/null' : `b/${path}`}`);
  return `${head.join('\n')}\n${patch.endsWith('\n') ? patch : `${patch}\n`}`;
}

