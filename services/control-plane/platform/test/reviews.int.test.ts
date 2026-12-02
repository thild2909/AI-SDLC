/**
 * Code & Reviews service against the real Postgres (RLS through aeip_app): harness workspace-diff ingestion, GitHub PR
 * ingestion through a fake Tool Gateway, threads, approval rules, Code Review Agent runs producing typed evidence that
 * makes the task's G4 / GD gates pass or fail, finding apply (proposal + human confirmation) / reject (memory feedback),
 * traceability, events and tenant isolation.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RiskTier } from '../src/common/contracts.js';
import { Db } from '../src/db/db.js';
import { PgEventStore } from '../src/events/event-store.js';
import { PgEventSink } from '../src/events/sink.js';
import { FilesystemBlobStore } from '../src/evidence/blob.js';
import { TargetKind } from '../src/evidence/core.js';
import { EvidenceService } from '../src/evidence/evidence.service.js';
import { PgEvidenceRepository } from '../src/evidence/pg-repo.js';
import { FakeCodeReviewAgent, type PullRequestSource, type ReviewReportDto, type SecurityCheckDto } from '../src/reviews/clients.js';
import { ReviewService, type ReviewActor } from '../src/reviews/reviews.service.js';
import { PgReviewStore } from '../src/reviews/store.js';
import { LeaseManager } from '../src/work/lease.js';
import { WorkEvidenceContextResolver } from '../src/work/context.js';
import { PgWorkStore } from '../src/work/pg-store.js';
import { SpecService } from '../src/work/specs.service.js';
import { WorkflowService } from '../src/work/workflows.service.js';
import { WorkItemService } from '../src/work/work-items.service.js';
import { DB_URL, dbAvailable } from './app-harness.js';
import { descriptor, specBody, uniqueTenant } from './helpers.js';

const up = await dbAvailable() && await (async () => {
  const db = new Db(DB_URL, 'aeip_app', 1);
  try { return (await db.pool.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0018_reviews.sql'`)).rowCount === 1; } finally { await db.close(); }
})();

const DIFF = `diff --git a/src/api/users.ts b/src/api/users.ts
--- a/src/api/users.ts
+++ b/src/api/users.ts
@@ -1,3 +1,5 @@
 export function getUser(id: string) {
-  return db.find(id);
+  const user = db.find(id);
+  console.log(user);
+  return user;
 }
`;
const ann: ReviewActor = { id: 'ann', kind: 'human', roles: ['member'] };
const carl: ReviewActor = { id: 'carl', kind: 'human', roles: ['approver'] };
const dora: ReviewActor = { id: 'dora', kind: 'human', roles: ['approver'] };
const bot: ReviewActor = { id: 'reviewer', kind: 'agent', roles: [] };

const check = (method: string, result: string, over: Partial<SecurityCheckDto> = {}): SecurityCheckDto => ({ method, result, examined: 1, total: 1, summary: `${method} ${result}`, findings: [], ruleSetVersion: 'test@1', limitations: [], ...over });
const allPass = (): ReviewReportDto => ({
  findings: [{ source: 'analyzer', ruleId: 'debug.console_log', severity: 'low', category: 'style', file: 'src/api/users.ts', line: 3, title: 'Debug leftover', rationale: 'console.log in changed code', suggestedPatch: '--- a/src/api/users.ts\n+++ b/src/api/users.ts\n@@ -2,3 +2,2 @@\n   const user = db.find(id);\n-  console.log(user);\n   return user;\n' }],
  checks: ['secret_scan', 'sca', 'sast', 'docs_links', 'api_docs_sync'].map((m) => check(m, 'passed')), llmStatus: 'completed', llmModel: 'fake', llmError: '', analyzers: ['guard.parse_diff', 'rules'], guardUsed: true,
});

describe.skipIf(!up)('ReviewService (Postgres)', () => {
  const db = new Db(DB_URL, 'aeip_app', 6);
  const eventStore = new PgEventStore(db);
  const events = new PgEventSink(eventStore);
  const work = new PgWorkStore(db);
  const workItems = new WorkItemService(work, events);
  const specs = new SpecService(work, events);
  const workflows = new WorkflowService(work, new LeaseManager(work, events), events);
  const blobs = new FilesystemBlobStore(mkdtempSync(join(tmpdir(), 'msn-reviews-')));
  const evidence = new EvidenceService(new PgEvidenceRepository(db), new WorkEvidenceContextResolver(work), blobs, events);
  const agent = new FakeCodeReviewAgent();
  const prCalls: Array<{ capability: string; args: Record<string, unknown> }> = [];
  const HEAD = 'd'.repeat(40);
  // result PR state served by the fake gateway (pr.reviews / pr.checks / pr.merge_result)
  const gh = { approvals: ['carl'] as string[], changes: [] as string[], ci: 'pending', merged: false };
  const prs: PullRequestSource = {
    async invoke(_scope, capability, args) {
      prCalls.push({ capability, args });
      if (capability === 'pr.reviews') {
        return { ok: true, items: [{ number: args.number, state: gh.merged ? 'merged' : 'open', head_sha: HEAD, approvals: gh.approvals, stale_approvals: [], changes_requested: gh.changes,
          merge_commit_sha: gh.merged ? 'm'.repeat(40) : '', merged_at: gh.merged ? '2026-12-02T12:00:00Z' : '' }] };
      }
      if (capability === 'pr.checks') {
        return { ok: true, items: [{ head_sha: HEAD, status: gh.ci, checks: [{ name: 'build', state: gh.ci === 'pending' ? 'pending' : gh.ci, url: 'https://ci/1' }] }] };
      }
      if (capability === 'pr.merge_result') {
        gh.merged = true;
        return { ok: true, items: [{ merged: true, already_merged: false, sha: 'm'.repeat(40), merged_at: '2026-12-02T12:00:00Z', merge_method: args.merge_method }] };
      }
      if (capability === 'pr.publish_result') {
        if (args.head === 'msn/wi-ask') return { ok: false, items: [], errorCode: 'APPROVAL_REQUIRED', errorMessage: 'approval required: SE2' };
        return { ok: true, items: [{ number: 21, url: 'https://github.com/acme/app/pull/21', state: 'open', created: prCalls.filter((c) => c.capability === 'pr.publish_result').length === 1 }] };
      }
      if (capability === 'repo.read') {
        // head 'h…' is served for listings and package.json only; README.md exists only at the base 'b…'
        if (args.path === '' && args.ref === 'h'.repeat(40)) return { ok: true, items: [{ type: 'file', path: 'README.md', size: 6 }, { type: 'dir', path: 'src' }] };
        if (args.path === 'package.json' && args.ref === 'h'.repeat(40)) return { ok: true, items: [{ type: 'file', path: 'package.json', content: '{"name":"app"}\n' }] };
        if (args.path === 'README.md' && args.ref === 'b'.repeat(40)) return { ok: true, items: [{ type: 'file', path: 'README.md', content: '# app\nmore\n' }] };
        return { ok: false, items: [], errorCode: 'NOT_FOUND', errorMessage: 'Not Found' };
      }
      if (capability === 'pr.get') return { ok: true, items: [{ number: 7, title: 'Add rate limit', author: 'octo', url: 'https://github.test/acme/app/pull/7', head_sha: 'h'.repeat(40), base_sha: 'b'.repeat(40) }] };
      if (args.page === 1) return { ok: true, items: [{ filename: 'src/limit.ts', status: 'added', patch: '@@ -0,0 +1,2 @@\n+export const LIMIT = 10;\n+export const WINDOW = 60;' }, { filename: 'README.md', status: 'modified', patch: '@@ -1 +1,2 @@\n # app\n+Rate limit: 10/min' }] };
      return { ok: true, items: [] };
    },
  };
  const svc = new ReviewService({ store: new PgReviewStore(db), evidence, workflows, workItems, agent, prs, blobs, events,
    previewUrl: async (_t, target) => (target.projectId === 'shop' ? 'https://staging.shop.example.com/' : null) });
  const A = uniqueTenant('rva'); const B = uniqueTenant('rvb');

  async function taskWorld(tier: RiskTier) {
    const wi = await workItems.create(A, { projectId: 'shop', kind: 'feature', title: `Users API ${tier}`, createdBy: 'user:ann', riskTier: tier, riskOverrideBy: 'ann' }, { kind: 'human', id: 'ann' });
    const v = await specs.createSpec(A, { workItemId: wi.workItemId, lifecycleMode: 'spec_anchored', body: specBody(['AC-1', 'AC-2']), createdBy: { kind: 'human', id: 'ann' } });
    await specs.submitForReview(A, v.specId, 1, { kind: 'human', id: 'ann' });
    await specs.approve(A, v.specId, 1, { kind: 'human', id: 'bob' });
    const plan = await workflows.upsertPlan(A, descriptor(A, wi.workItemId, v.specId), { kind: 'orchestrator', id: 'o' });
    const impl = plan.tasks.find((t) => t.nodeId === 'impl')!;
    return { wi, spec: v, task: impl };
  }
  /** What the platform gRPC EvidenceService.Record does for a harness `workspace_diff` envelope. */
  async function harnessDiff(taskId: string, diff: string) {
    const ref = await evidence.storeArtifact(A, Buffer.from(diff, 'utf8'), { contentType: 'text/x-diff' });
    const ev = await evidence.record(A, {
      tenantId: A, projectId: 'shop', subject: { kind: 'task', id: taskId }, operation: 'workspace_diff', method: 'workspace_diff', params: { kind: 'workspace_diff', diff_sha256: ref.sha256 },
      result: 'passed', confidence: 'observed', authority: 'our_run', environment: { commit: 'c0ffee' }, producer: { principal: 'system:harness' }, artifacts: [{ role: 'supporting', sha256: ref.sha256, contentType: 'text/x-diff' }],
    });
    await evidence.bind(A, ev.evidenceId, { kind: TargetKind.TASK, id: taskId }, 'supporting');
    return ev;
  }

  let t2: Awaited<ReturnType<typeof taskWorld>>;
  let csId = '';
  beforeAll(async () => { t2 = await taskWorld('T2'); });
  afterAll(async () => { await db.close(); });

  it('ingests the harness workspace diff into a change set (files/hunks/lines parsed server-side); same diff ⇒ idempotent', async () => {
    await expect(svc.ingestHarnessDiff(A, 'human:ann', { taskId: t2.task.taskId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const ev = await harnessDiff(t2.task.taskId, DIFF);
    const r = await svc.ingestHarnessDiff(A, 'human:ann', { taskId: t2.task.taskId });
    expect(r).toMatchObject({ created: true, revision: 1, evidenceId: ev.evidenceId });
    expect(r.changeSet).toMatchObject({ source: 'harness', sourceRef: `task:${t2.task.taskId}`, author: 'agent:developer', authorKind: 'agent', riskTier: 'T2', workItemId: t2.wi.workItemId, baseCommit: 'c0ffee' });
    csId = r.changeSet.changeSetId;
    expect((await svc.ingestHarnessDiff(A, 'human:ann', { taskId: t2.task.taskId })).newRevision).toBe(false);
    const view = await svc.get(A, ann, csId);
    expect(view.files).toHaveLength(1);
    expect(view.files[0]!.hunks[0]!.lines.filter((l) => l.kind === 'add').map((l) => l.newLine)).toEqual([2, 3, 4]);
    expect(view.revision.stats).toEqual({ files: 1, additions: 3, deletions: 1 });
    expect(view.approval).toMatchObject({ state: 'pending', required: { approvals: 1, humanApproverRole: true } });
    expect(view.permissions).toMatchObject({ canApprove: false, canComment: true }); // ann is a member, T2 needs an approver
  });

  it('work item RESULT diff (harness PublishResult, subject = work item) → change set harness / wi:<id>; idempotent on the same head', async () => {
    const wiId = t2.wi.workItemId;
    const result = async (diff: string, head: string) => {
      const ref = await evidence.storeArtifact(A, Buffer.from(diff, 'utf8'), { contentType: 'text/x-diff' });
      const ev = await evidence.record(A, {
        tenantId: A, projectId: 'shop', subject: { kind: 'work_item', id: wiId }, operation: 'workspace_diff', method: 'workspace_diff',
        params: { kind: 'workspace_diff', scope: 'work_item', diff_sha256: ref.sha256, head_commit: head, base_commit: 'base1', changed_files: ['src/api/users.ts'], branch: 'msn/wi' },
        result: 'passed', confidence: 'observed', authority: 'our_run', environment: { commit: head }, producer: { principal: 'system:harness' }, artifacts: [{ role: 'supporting', sha256: ref.sha256, contentType: 'text/x-diff' }],
      });
      await evidence.bind(A, ev.evidenceId, { kind: TargetKind.WORK_ITEM, id: wiId }, 'supporting');
      return ev;
    };
    const ev = await result(DIFF, 'head1');
    const r = await svc.ingestWorkItemDiff(A, 'system:reviews', { workItemId: wiId, evidenceId: ev.evidenceId });
    expect(r).toMatchObject({ created: true, revision: 1 });
    expect(r.changeSet).toMatchObject({ source: 'harness', sourceRef: `wi:${wiId}`, workItemId: wiId, taskId: null, headCommit: 'head1', baseCommit: 'base1' });
    // same head ⇒ the existing change set, no new revision (even when re-published with another diff rendering)
    const again = await svc.ingestWorkItemDiff(A, 'system:reviews', { workItemId: wiId });
    expect(again).toMatchObject({ newRevision: false, changeSet: { changeSetId: r.changeSet.changeSetId } });
    await result(DIFF.replace('console.log(user);', 'console.debug(user);'), 'head2');
    const next = await svc.ingestWorkItemDiff(A, 'system:reviews', { workItemId: wiId });
    expect(next).toMatchObject({ newRevision: true, revision: 2, changeSet: { changeSetId: r.changeSet.changeSetId } });
  });

  it('result pull request (SDLC stage 5): URL recorded on the result change set + event; re-publish reuses it; approval required ⇒ skipped', async () => {
    const wiId = t2.wi.workItemId;
    const input = { workItemId: wiId, remote: 'git@github.com:acme/app.git', branch: `msn/wi-${wiId}`, headCommit: 'head2', title: 'Users API' };
    const pr = await svc.openResultPullRequest(A, input);
    expect(pr).toMatchObject({ opened: true, number: 21, repo: 'acme/app', created: true });
    const again = await svc.openResultPullRequest(A, input);
    expect(again).toMatchObject({ opened: true, number: 21, created: false });
    const list = await svc.list(A, ann, { workItemId: wiId });
    expect(list.items.find((c) => c.sourceRef === `wi:${wiId}`)).toMatchObject({ url: 'https://github.com/acme/app/pull/21' });
    const skipped = await svc.openResultPullRequest(A, { ...input, branch: 'msn/wi-ask' });
    expect(skipped).toMatchObject({ opened: false, skippedReason: expect.stringContaining('APPROVAL_REQUIRED') });
    const evs = (await eventStore.query(A, { limit: 2000 })).filter((e) => e.workItemId === wiId);
    expect(evs.filter((e) => e.eventType === 'work_item.pull_request_opened')).toHaveLength(2);
    expect(evs.find((e) => e.eventType === 'work_item.pull_request_opened')?.payload).toMatchObject({ number: 21, url: 'https://github.com/acme/app/pull/21', repo: 'acme/app' });
    expect(evs.some((e) => e.eventType === 'work_item.pull_request_skipped')).toBe(true);
    prCalls.length = 0; // the PR import test below asserts its own gateway calls
  });

  it('result PR approvals + CI (stage 5/7): recorded as work-item evidence for GQ; merge refused until satisfied, then merged once', async () => {
    const wiId = t2.wi.workItemId;
    const r1 = await svc.refreshResultPullRequest(A, wiId);
    expect(r1).toMatchObject({ applicable: true, pr: { repo: 'acme/app', number: 21 }, review: { approvals: ['carl'], requiredApprovals: 2, headSha: HEAD }, ci: { status: 'pending' } });
    let qa = await evidence.qaReport(A, wiId);
    expect(qa.pullRequest).toMatchObject({ applicable: true, number: 21, approvals: { status: 'missing', required: 2, count: 1 }, ci: { status: 'pending', checks: [{ name: 'build', state: 'pending' }] } });
    expect(qa.blockers).toEqual(expect.arrayContaining([expect.stringMatching(/^pull request approvals missing: 1\/2 on #21/), expect.stringMatching(/^CI pending on dddddddddddd/)]));
    // unchanged facts ⇒ no new evidence version
    const r2 = await svc.refreshResultPullRequest(A, wiId);
    expect(r2.evidenceIds).toEqual(r1.evidenceIds);

    const refused = await svc.mergeResultPullRequest(A, { workItemId: wiId, headCommit: HEAD });
    expect(refused).toMatchObject({ merged: false, skipped: false, conflict: true, reason: expect.stringContaining('1/2 human approval') });
    expect(prCalls.some((c) => c.capability === 'pr.merge_result')).toBe(false);
    expect(await svc.mergeResultPullRequest(A, { workItemId: wiId, headCommit: 'e'.repeat(40) })).toMatchObject({ merged: false, conflict: true, reason: expect.stringContaining('not the approved result') });

    gh.approvals = ['carl', 'dora']; gh.ci = 'failed';
    expect(await svc.mergeResultPullRequest(A, { workItemId: wiId })).toMatchObject({ merged: false, reason: expect.stringContaining('CI failed') });
    qa = await evidence.qaReport(A, wiId);
    expect(qa.failures).toEqual(expect.arrayContaining([expect.stringMatching(/^CI failed on dddddddddddd/)]));

    gh.ci = 'passed';
    const merged = await svc.mergeResultPullRequest(A, { workItemId: wiId, headCommit: HEAD, mergeMethod: 'rebase', tier: 'T2' });
    expect(merged).toMatchObject({ merged: true, alreadyMerged: false, sha: 'm'.repeat(40), mergedAt: '2026-12-02T12:00:00Z', mergeMethod: 'rebase', number: 21, repo: 'acme/app' });
    expect(prCalls.find((c) => c.capability === 'pr.merge_result')?.args).toMatchObject({ repo: 'acme/app', number: 21, sha: HEAD, merge_method: 'rebase', min_approvals: 2 });
    qa = await evidence.qaReport(A, wiId);
    expect(qa.pullRequest).toMatchObject({ state: 'merged', approvals: { status: 'satisfied', count: 2 }, ci: { status: 'passed' }, merged: { sha: 'm'.repeat(40), at: '2026-12-02T12:00:00Z', method: 'rebase' } });
    const list = await svc.list(A, ann, { workItemId: wiId });
    expect(list.items.find((c) => c.sourceRef === `wi:${wiId}`)).toMatchObject({ status: 'merged' });
    // idempotent: an already merged PR is merged (no second merge call)
    expect(await svc.mergeResultPullRequest(A, { workItemId: wiId })).toMatchObject({ merged: true, alreadyMerged: true, sha: 'm'.repeat(40) });
    expect(prCalls.filter((c) => c.capability === 'pr.merge_result')).toHaveLength(1);
    const evs = (await eventStore.query(A, { limit: 2000 })).filter((e) => e.workItemId === wiId);
    expect(evs.filter((e) => e.eventType === 'work_item.result_merge_failed').length).toBeGreaterThanOrEqual(3);
    expect(evs.find((e) => e.eventType === 'work_item.result_merged')?.payload).toMatchObject({ number: 21, sha: 'm'.repeat(40), mergeMethod: 'rebase' });
    // no PR recorded ⇒ skipped
    const other = await taskWorld('T1');
    expect(await svc.mergeResultPullRequest(A, { workItemId: other.wi.workItemId })).toMatchObject({ merged: false, skipped: true });
    expect(await svc.refreshResultPullRequest(A, other.wi.workItemId)).toMatchObject({ applicable: false });
    prCalls.length = 0;
  });

  it('threads: anchored to a line on a side present in the diff; resolve and reopen; agents may comment', async () => {
    await expect(svc.openThread(A, ann, { changeSetId: csId, filePath: 'src/api/users.ts', line: 40, side: 'new', body: 'x' })).rejects.toMatchObject({ code: 'BAD_INPUT' });
    const t = await svc.openThread(A, ann, { changeSetId: csId, filePath: 'src/api/users.ts', line: 3, side: 'new', body: 'Why log the user?' });
    const r = await svc.reply(A, bot, { threadId: t.threadId, body: 'Leftover debug output; suggest removing it.' });
    expect(r.comments.map((c) => c.authorKind)).toEqual(['human', 'agent']);
    expect((await svc.setThreadStatus(A, ann, { threadId: t.threadId, status: 'resolved' })).status).toBe('resolved');
    expect((await svc.setThreadStatus(A, ann, { threadId: t.threadId, status: 'open' })).status).toBe('open');
    const old = await svc.openThread(A, ann, { changeSetId: csId, filePath: 'src/api/users.ts', line: 2, side: 'old', body: 'old side ok' });
    expect(old.side).toBe('old');
  });

  it('G4/GD: nothing produced ⇒ blocked (missing evidence); review checks passed ⇒ G4 and GD pass', async () => {
    const before = await svc.evaluateGates(A, csId);
    expect(before.gates.find((g) => g.gate === 'G4')).toMatchObject({ status: 'blocked' });
    expect(before.gates.find((g) => g.gate === 'G4')!.reasons.join(' ')).toMatch(/missing evidence: sast/);
    agent.report = () => allPass();
    const run = await svc.runAnalysis(A, ann, { changeSetId: csId });
    expect(run.run).toMatchObject({ status: 'completed', llmStatus: 'completed' });
    expect(run.checks.map((c) => [c.method, c.result, c.boundToTask])).toEqual(['secret_scan', 'sca', 'sast', 'docs_links', 'api_docs_sync'].map((m) => [m, 'passed', t2.task.taskId]));
    expect(run.findings).toHaveLength(1);
    expect(run.findings[0]).toMatchObject({ line: 3, severity: 'low', category: 'style', status: 'open' });
    expect(agent.calls.at(-1)).toMatchObject({ riskTier: 'T2', taskId: t2.task.taskId, acceptanceCriteria: ['AC-1: AC-1 holds'], previewUrl: 'https://staging.shop.example.com/' }); // the task's acceptance refs + preview (DAST)
    const ev = await evidence.get(A, run.checks[0]!.evidenceId!);
    expect(ev).toMatchObject({ method: 'secret_scan', result: 'passed', authority: 'our_run', confidence: 'observed', subject: { kind: 'task', id: t2.task.taskId }, producer: { principal: 'agent:reviewer' } });
    const after = await svc.evaluateGates(A, csId);
    expect(after.gates.map((g) => [g.gate, g.status])).toEqual([['G4', 'passed'], ['GD', 'passed']]);
  });

  it('a re-run that finds a secret supersedes the pass: G4 fails; GD fails when public API changed without docs', async () => {
    agent.report = () => ({
      ...allPass(), findings: [],
      checks: [
        check('secret_scan', 'failed', { findings: [{ source: 'security', ruleId: 'secret.aws_access_key', severity: 'critical', category: 'security', file: 'src/api/users.ts', line: 2, title: 'AWS key', rationale: 'hard-coded credential', suggestedPatch: '' }] }),
        check('sca', 'passed'), check('sast', 'passed'), check('docs_links', 'passed'), check('api_docs_sync', 'failed', { summary: 'exported getUser changed; no docs updated' }),
      ],
    });
    const run = await svc.runAnalysis(A, ann, { changeSetId: csId, skipLlm: true });
    expect(run.findings.map((f) => [f.source, f.severity])).toEqual([['security', 'critical']]);
    const g = await svc.evaluateGates(A, csId);
    expect(g.gates.find((x) => x.gate === 'G4')).toMatchObject({ status: 'failed' });
    expect(g.gates.find((x) => x.gate === 'G4')!.reasons.join(' ')).toMatch(/secret_scan failed/);
    expect(g.gates.find((x) => x.gate === 'GD')).toMatchObject({ status: 'failed' });
    const sec = await svc.security(A, csId);
    expect(sec.checks.find((c) => c.method === 'secret_scan')).toMatchObject({ result: 'failed', findingsCount: 1 });
    expect(sec.missing).toEqual([]);
    // and back to green: the newest result per lineage is what counts (not_run never passes)
    agent.report = () => ({ ...allPass(), checks: ['secret_scan', 'sca', 'docs_links', 'api_docs_sync'].map((m) => check(m, 'passed')).concat(check('sast', 'not_run', { examined: 0 })) });
    await svc.runAnalysis(A, ann, { changeSetId: csId, skipLlm: true });
    const g2 = await svc.evaluateGates(A, csId, ['G4']);
    expect(g2.gates[0]).toMatchObject({ gate: 'G4', status: 'blocked' });
    expect(g2.gates[0]!.reasons.join(' ')).toMatch(/sast has no valid pass/);
  });

  it('iac_scan is stored as a review check and recorded as evidence; a failing IaC scan fails G4 (migration 0052)', async () => {
    const five = ['secret_scan', 'sca', 'sast', 'docs_links', 'api_docs_sync'].map((m) => check(m, 'passed'));
    agent.report = () => ({ ...allPass(), findings: [], checks: [...five, check('iac_scan', 'failed', { summary: '1 IaC file(s) (kubernetes) scanned by built-in; 1 critical/high, 0 other', ruleSetVersion: 'msn-iac@1.0.0' })] });
    const run = await svc.runAnalysis(A, ann, { changeSetId: csId, skipLlm: true });
    const iac = run.checks.find((c) => c.method === 'iac_scan');
    expect(iac).toMatchObject({ result: 'failed', boundToTask: t2.task.taskId });
    expect(await evidence.get(A, iac!.evidenceId!)).toMatchObject({ method: 'iac_scan', result: 'failed', authority: 'our_run', subject: { kind: 'task', id: t2.task.taskId } });
    const g = await svc.evaluateGates(A, csId, ['G4']);
    expect(g.gates[0]).toMatchObject({ gate: 'G4', status: 'failed' });
    expect(g.gates[0]!.reasons.join(' ')).toMatch(/iac_scan failed/);
    expect((await svc.security(A, csId)).checks.map((c) => c.method)).toContain('iac_scan');
    agent.report = () => ({ ...allPass(), checks: [...five, check('iac_scan', 'passed')] });
    await svc.runAnalysis(A, ann, { changeSetId: csId, skipLlm: true });
    expect((await svc.evaluateGates(A, csId, ['G4'])).gates[0]).toMatchObject({ status: 'passed' });
  });

  it('an unreachable agent stores a failed run and writes NO evidence', async () => {
    const saved = agent.report;
    agent.report = () => { throw new Error('UNAVAILABLE: connect failed'); };
    const r = await svc.runAnalysis(A, ann, { changeSetId: csId });
    expect(r.run).toMatchObject({ status: 'failed', llmStatus: 'not_run' });
    expect(r.checks).toEqual([]);
    agent.report = saved;
  });

  it('approval rules: agent never approves, member cannot approve T2, approver can; author cannot self-approve', async () => {
    await expect(svc.decide(A, bot, { changeSetId: csId, decision: 'approve' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', reason: 'AGENT_CANNOT_APPROVE' });
    await expect(svc.decide(A, ann, { changeSetId: csId, decision: 'approve' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', reason: 'APPROVER_ROLE_REQUIRED' });
    const rc = await svc.decide(A, bot, { changeSetId: csId, decision: 'request_changes', body: 'remove the debug log' });
    expect(rc.status).toBe('changes_requested');
    const ok = await svc.decide(A, carl, { changeSetId: csId, decision: 'approve', body: 'lgtm' });
    expect(ok.status).toBe('changes_requested'); // the agent's request_changes still stands
    const manual = await svc.createManual(A, carl, { taskId: t2.task.taskId, title: 'Carl’s hotfix', unifiedDiff: DIFF });
    await expect(svc.decide(A, carl, { changeSetId: manual.changeSet.changeSetId, decision: 'approve' })).rejects.toMatchObject({ reason: 'SELF_APPROVAL' });
    const d2 = await svc.decide(A, dora, { changeSetId: manual.changeSet.changeSetId, decision: 'approve' });
    expect(d2).toMatchObject({ status: 'approved' });
    expect(d2.evidenceId).toMatch(/^ev_/);
    expect(await evidence.get(A, d2.evidenceId!)).toMatchObject({ method: 'review', authority: 'human_review', result: 'passed' });
  });

  it('T3 requires two distinct approvers (2-person rule)', async () => {
    const t3 = await taskWorld('T3');
    await harnessDiff(t3.task.taskId, DIFF);
    const cs = (await svc.ingestHarnessDiff(A, 'human:ann', { taskId: t3.task.taskId })).changeSet;
    expect((await svc.decide(A, carl, { changeSetId: cs.changeSetId, decision: 'approve' })).approval).toMatchObject({ state: 'pending', missing: 1 });
    expect((await svc.decide(A, carl, { changeSetId: cs.changeSetId, decision: 'approve' })).approval).toMatchObject({ state: 'pending', missing: 1 });
    const two = await svc.decide(A, dora, { changeSetId: cs.changeSetId, decision: 'approve' });
    expect(two.approval).toMatchObject({ state: 'approved', approvers: ['human:carl', 'human:dora'] });
  });

  it('apply a finding: Supervised ⇒ proposal awaiting a human; confirm makes it current and resets approvals', async () => {
    agent.report = () => allPass();
    const run = await svc.runAnalysis(A, ann, { changeSetId: csId });
    const f = run.findings[0]!;
    const p = await svc.applyFinding(A, bot, { findingId: f.findingId, mode: 'supervised' });
    expect(p).toMatchObject({ confirmed: false });
    let view = await svc.get(A, ann, csId);
    expect(view.proposals.map((x) => x.revision)).toEqual([p.proposalRevision]);
    expect(view.changeSet.currentRevision).toBe(1);
    await expect(svc.confirmProposal(A, bot, { changeSetId: csId, revision: p.proposalRevision })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await svc.confirmProposal(A, ann, { changeSetId: csId, revision: p.proposalRevision });
    view = await svc.get(A, ann, csId);
    expect(view.changeSet.currentRevision).toBe(p.proposalRevision);
    expect(view.revision.stats).toEqual({ files: 1, additions: 2, deletions: 1 });
    expect(view.findings.find((x) => x.findingId === f.findingId)).toBeUndefined(); // findings shown are the current revision's
    expect(view.approval.approvers).toEqual([]); // carl's approval was for revision 1
    const diff = await svc.diff(A, csId);
    expect(diff.unifiedDiff).not.toContain('console.log');
  });

  it('autonomous agents may self-confirm only T0–T1; reject records the reason as memory feedback', async () => {
    const t1 = await taskWorld('T1');
    await harnessDiff(t1.task.taskId, DIFF);
    const cs = (await svc.ingestHarnessDiff(A, 'human:ann', { taskId: t1.task.taskId })).changeSet;
    agent.report = () => allPass();
    const f = (await svc.runAnalysis(A, ann, { changeSetId: cs.changeSetId })).findings[0]!;
    expect(await svc.applyFinding(A, bot, { findingId: f.findingId, mode: 'autonomous' })).toMatchObject({ confirmed: true, currentRevision: 2 });
    agent.report = () => ({ ...allPass(), findings: [{ ...allPass().findings[0]!, ruleId: 'correctness.null_user', line: 3, title: 'Return null explicitly', suggestedPatch: '--- a/src/api/users.ts\n+++ b/src/api/users.ts\n@@ -3,1 +3,1 @@\n-  return user;\n+  return user ?? null;\n' }] });
    const f2 = (await svc.runAnalysis(A, ann, { changeSetId: csId })).findings[0]!;
    agent.report = () => allPass();
    expect(await svc.applyFinding(A, bot, { findingId: f2.findingId, mode: 'autonomous' })).toMatchObject({ confirmed: false }); // T2
    await expect(svc.rejectFinding(A, ann, { findingId: f2.findingId, reason: 'no' })).rejects.toMatchObject({ code: 'BAD_INPUT' });
    const f3 = (await svc.runAnalysis(A, ann, { changeSetId: cs.changeSetId })).findings[0]!;
    const rej = await svc.rejectFinding(A, ann, { findingId: f3.findingId, reason: 'Logging is required by the audit spec here' });
    expect(rej).toMatchObject({ status: 'rejected', memoryRef: expect.stringMatching(/^mem_/), rejectionReason: 'Logging is required by the audit spec here' });
    expect(agent.feedback.at(-1)).toMatchObject({ ruleId: 'debug.console_log', reason: 'Logging is required by the audit spec here', decidedBy: 'human:ann' });
  });

  it('GitHub PR ingestion via the Tool Gateway (pr.get + paged pr.files)', async () => {
    const r = await svc.ingestPullRequest(A, ann, { repo: 'acme/app', number: 7, projectId: 'shop' });
    expect(r.changeSet).toMatchObject({ source: 'github_pr', sourceRef: 'acme/app#7', author: 'github:octo', authorKind: 'external', title: 'Add rate limit', headCommit: 'h'.repeat(40) });
    expect(prCalls.map((c) => c.capability)).toEqual(['pr.get', 'pr.files']);
    const v = await svc.get(A, ann, r.changeSet.changeSetId);
    expect(v.files.map((f) => [f.newPath, f.status])).toEqual([['src/limit.ts', 'added'], ['README.md', 'modified']]);
  });

  it('code browser: repository tree at the head, files from the diff / repo / base + hunks (repo.read via the gateway)', async () => {
    const r = await svc.ingestPullRequest(A, ann, { repo: 'acme/app', number: 7, projectId: 'shop' });
    const id = r.changeSet.changeSetId;
    expect(await svc.codeTree(A, ann, { id })).toEqual({ available: true, repo: 'acme/app', ref: 'h'.repeat(40), path: '', entries: [{ type: 'dir', path: 'src', size: null }, { type: 'file', path: 'README.md', size: 6 }] });
    expect(await svc.codeTree(A, ann, { id, path: 'nope' })).toMatchObject({ available: true, entries: [] });
    expect(await svc.codeFile(A, ann, { id, path: 'src/limit.ts' })).toMatchObject({ available: true, origin: 'diff', content: 'export const LIMIT = 10;\nexport const WINDOW = 60;\n' });
    expect(await svc.codeFile(A, ann, { id, path: 'package.json' })).toMatchObject({ available: true, origin: 'repo', ref: 'h'.repeat(40), content: '{"name":"app"}\n' });
    expect(await svc.codeFile(A, ann, { id, path: 'README.md' })).toMatchObject({ available: true, origin: 'reconstructed', ref: 'b'.repeat(40), content: '# app\nRate limit: 10/min\nmore\n' });
    expect(await svc.codeFile(A, ann, { id, path: 'missing.ts' })).toMatchObject({ available: false });
    await expect(svc.codeFile(A, ann, { id, path: '../secret' })).rejects.toMatchObject({ code: 'BAD_INPUT' });
    expect(prCalls.filter((c) => c.capability === 'repo.read').every((c) => c.args.repo === 'acme/app')).toBe(true);
  });

  it('traceability: AC × proof level from the evidence module (unexamined ACs stay unexamined)', async () => {
    const tr = await svc.traceability(A, csId);
    expect(tr.levels).toEqual(['P0', 'P1', 'P2', 'P3', 'P4']);
    expect(tr.rows.map((r) => [r.acId, r.result])).toEqual([['AC-1', 'unexamined']]); // impl task covers AC-1
    const target = tr.rows[0]!.target;
    const ev = await evidence.record(A, { tenantId: A, projectId: 'shop', subject: { kind: 'task', id: t2.task.taskId }, operation: 'check:unit:AC-1', method: 'unit_test', params: { check_id: 'unit:AC-1' }, result: 'passed', confidence: 'observed', authority: 'our_run', producer: { principal: 'system:harness' } });
    await evidence.bind(A, ev.evidenceId, { kind: TargetKind.AC, id: target }, 'proof');
    const tr2 = await svc.traceability(A, csId);
    expect(tr2.rows[0]).toMatchObject({ acId: 'AC-1', proofLevel: 'P2', cells: { P2: [ev.evidenceId] } });
  });

  it('list filters: status, project, needs-my-review', async () => {
    const all = await svc.list(A, carl, { status: 'active' });
    expect(all.items.length).toBeGreaterThanOrEqual(3);
    const mine = await svc.list(A, carl, { needsMyReview: true });
    expect(mine.items.every((i) => i.needsMyReview && i.author !== 'human:carl')).toBe(true);
    expect((await svc.list(A, carl, { projectId: 'nope' })).items).toEqual([]);
  });

  it('every state change emitted a hash-chained event; the chain verifies', async () => {
    // a newer workspace diff for the same task becomes a new revision of the same change set
    await harnessDiff(t2.task.taskId, `${DIFF}diff --git a/docs/users.md b/docs/users.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/users.md\n@@ -0,0 +1 @@\n+# Users API\n`);
    const re = await svc.ingestHarnessDiff(A, 'human:ann', { taskId: t2.task.taskId });
    expect(re).toMatchObject({ created: false, newRevision: true });
    expect(re.changeSet.changeSetId).toBe(csId);
    const types = new Set((await eventStore.query(A, { limit: 2000 })).map((e) => e.eventType));
    for (const t of ['review.change_set_created', 'review.thread_opened', 'review.comment_added', 'review.thread_resolved', 'review.thread_reopened', 'review.decision_recorded',
      'review.change_set_approved', 'review.analysis_completed', 'review.analysis_failed', 'review.finding_apply_proposed', 'review.proposal_confirmed', 'review.finding_rejected', 'review.revision_added']) expect(types).toContain(t);
    expect((await eventStore.verifyChain(A)).ok).toBe(true);
  });

  it('tenant isolation: another tenant sees nothing and cannot write into this tenant (RLS WITH CHECK)', async () => {
    expect((await svc.list(B, carl, {})).items).toEqual([]);
    await expect(svc.get(B, carl, csId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(svc.decide(B, carl, { changeSetId: csId, decision: 'comment' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    for (const table of ['change_sets', 'revisions', 'files', 'threads', 'comments', 'decisions', 'analysis_runs', 'findings', 'security_checks']) {
      const n = await db.withTenant(B, (tx) => tx.query(`SELECT count(*)::int AS n FROM review.${table}`));
      expect((n.rows[0] as { n: number }).n).toBe(0);
    }
    await expect(db.withTenant(B, (tx) => tx.query(`INSERT INTO review.change_sets (change_set_id, tenant_id, project_id, title, source, source_ref, author, author_kind, risk_tier, status, current_revision, created_by)
      VALUES ('cs_forged', $1, 'p', 'x', 'manual', 'm', 'a', 'human', 'T1', 'open', 1, 'x')`, [A]))).rejects.toMatchObject({ code: '42501' });
    await expect(db.withTenant(A, (tx) => tx.query('UPDATE review.decisions SET decision = $1', ['approve']))).rejects.toThrow();
    await expect(db.withTenant(A, (tx) => tx.query(`INSERT INTO review.decisions (decision_id, tenant_id, change_set_id, revision, reviewer, reviewer_kind, decision) VALUES ('d_x', $1, $2, 1, 'agent:x', 'agent', 'approve')`, [A, csId]))).rejects.toMatchObject({ code: '23514' });
  });
});
