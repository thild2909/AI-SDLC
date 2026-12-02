/**
 * Built-in tool registrations — TYPED CODE, not YAML (CONVENTIONS rule 1). Progressive toolsets: `core` is listed
 * first; `scm_write`, `tracker`, `ci`, `browser` (and `mcp.<server>`) are hidden until enabled or first called.
 * Repo / issue / web content is target content ⇒ untrusted, wrapped in a nonce envelope.
 */
import { z } from 'zod/v4';
import { defineTool } from '../core/registry.js';
import type { ToolSpec } from '../core/types.js';

export const BACKEND_IDS = {
  githubApp: 'github_app',
  ghCli: 'gh_cli',
  githubActions: 'github_actions',
  jira: 'jira',
  webFetch: 'web_fetch',
  webSearchSearxng: 'web_search_searxng',
  webSearchBrave: 'web_search_brave',
  webSearchUnconfigured: 'web_search_unconfigured',
  playwright: 'playwright_runner',
} as const;

const repo = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'owner/name');
const branchName = z.string().min(1).max(200).regex(/^(?!\/)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]+(?<!\.lock)(?<!\/)$/, 'valid git branch name');
const issueKey = z.string().regex(/^[A-Z][A-Z0-9_]+-\d+$/, 'issue key like PROJ-123');
const READ_RETRY = { max: 2, on: ['TIMEOUT', 'UPSTREAM_TRANSIENT'] as ('TIMEOUT' | 'UPSTREAM_TRANSIENT')[] };
const NO_RETRY = { max: 0, on: [] };
const DAY = 24 * 60 * 60_000;

const githubBackends = [
  { id: BACKEND_IDS.githubApp, trust: 'high' as const, posture: 2 },
  { id: BACKEND_IDS.ghCli, trust: 'high' as const, posture: 2 },
];

export const repoRead = defineTool({
  toolId: 'github.repo_read', capability: 'repo.read', version: '1.0.0',
  summaryForAgent: 'Read a file (or list a directory) from a granted GitHub repository at an optional ref.',
  input: z.object({ repo, path: z.string().max(1000).default(''), ref: z.string().max(250).optional() }).strict(),
  effects: ['network', 'carries_target_content'], sideEffectClass: 'SE0', riskLevel: 'low',
  backends: githubBackends, timeoutMs: 20_000, retry: READ_RETRY, toolset: 'core',
});

export const codeSearch = defineTool({
  toolId: 'github.code_search', capability: 'code.search', version: '1.0.0',
  summaryForAgent: 'Search code text/symbols in a granted GitHub repository.',
  input: z.object({ repo, query: z.string().min(1).max(256), limit: z.number().int().min(1).max(100).optional() }).strict(),
  effects: ['network', 'carries_target_content'], sideEffectClass: 'SE0', riskLevel: 'low',
  backends: githubBackends, timeoutMs: 20_000, retry: READ_RETRY, toolset: 'core',
});

export const webFetch = defineTool({
  toolId: 'web.fetch', capability: 'web.fetch', version: '1.0.0',
  summaryForAgent: 'Fetch a public web page through the egress allowlist; returns extracted text (untrusted data).',
  input: z.object({ url: z.string().url().max(2000) }).strict(),
  effects: ['network', 'carries_target_content'], sideEffectClass: 'SE0', riskLevel: 'low', dataClassification: 'public',
  backends: [{ id: BACKEND_IDS.webFetch, trust: 'medium', posture: 1 }], timeoutMs: 15_000, retry: READ_RETRY, toolset: 'core',
});

/**
 * `web.search` — search RESULTS (title, url, snippet, published_at, rank, provider) to then `web.fetch`; untrusted data.
 * Backends are the configured providers in config order (MSN_WEB_SEARCH_PROVIDERS); the runtime re-registers the spec
 * with that order, or with the `web_search_unconfigured` placeholder when no provider is configured.
 */
export const webSearchTool = (backendIds: readonly string[] = [BACKEND_IDS.webSearchSearxng, BACKEND_IDS.webSearchBrave]) => defineTool({
  toolId: 'web.search', capability: 'web.search', version: '1.0.0',
  summaryForAgent: 'Search the public web (no login, no cookies); returns ranked results (title, url, snippet, published_at) as untrusted data. Fetch promising URLs with web.fetch.',
  input: z.object({
    query: z.string().trim().min(1).max(400),
    limit: z.number().int().min(1).max(20).optional(),
    language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'language like en or en-US').optional(),
    freshness: z.enum(['day', 'week', 'month', 'year']).optional(),
  }).strict(),
  effects: ['network', 'carries_target_content'], sideEffectClass: 'SE0', riskLevel: 'low', dataClassification: 'public',
  backends: backendIds.map((id) => ({ id, trust: 'medium' as const, posture: 1 })), timeoutMs: 15_000, retry: READ_RETRY, toolset: 'core',
});
export const webSearch = webSearchTool();

export const issueGet = defineTool({
  toolId: 'jira.issue_get', capability: 'issue.get', version: '1.0.0',
  summaryForAgent: 'Get a Jira issue (summary, status, description) by key.',
  input: z.object({ key: issueKey }).strict(),
  effects: ['network', 'carries_target_content'], sideEffectClass: 'SE0', riskLevel: 'low',
  backends: [{ id: BACKEND_IDS.jira, trust: 'high', posture: 2 }], timeoutMs: 15_000, retry: READ_RETRY, toolset: 'core',
});

export const prGet = defineTool({
  toolId: 'github.pr_get', capability: 'pr.get', version: '1.0.0',
  summaryForAgent: 'Get a pull request (title, author, state, head/base SHAs) from a granted GitHub repository.',
  input: z.object({ repo, number: z.number().int().positive() }).strict(),
  effects: ['network', 'carries_target_content'], sideEffectClass: 'SE0', riskLevel: 'low',
  backends: githubBackends, timeoutMs: 20_000, retry: READ_RETRY, toolset: 'core',
});

export const prFiles = defineTool({
  toolId: 'github.pr_files', capability: 'pr.files', version: '1.0.0',
  summaryForAgent: 'List one page of the files changed by a pull request, with their unified diff patches.',
  input: z.object({ repo, number: z.number().int().positive(), page: z.number().int().min(1).max(100).optional(), per_page: z.number().int().min(1).max(100).optional() }).strict(),
  effects: ['network', 'carries_target_content'], sideEffectClass: 'SE0', riskLevel: 'low',
  backends: githubBackends, timeoutMs: 30_000, retry: READ_RETRY, toolset: 'core',
});

// ---------------------------------------------------------------- scm_write
export const branchCreate = defineTool({
  toolId: 'github.branch_create', capability: 'git.branch.create', version: '1.0.0',
  summaryForAgent: 'Create a branch from a ref (default branch if omitted). The branch is owned by your task.',
  input: z.object({ repo, branch: branchName, from_ref: z.string().max(250).optional() }).strict(),
  effects: ['network', 'mutates_target'], sideEffectClass: 'SE2', riskLevel: 'medium',
  backends: githubBackends, timeoutMs: 20_000, retry: NO_RETRY, toolset: 'scm_write',
  ownership: { creates: { kind: 'branch', ref: (a) => `${String(a['repo'])}:${String(a['branch'])}`, ttlMs: 7 * DAY } },
});

export const commit = defineTool({
  toolId: 'github.commit', capability: 'git.commit', version: '1.0.0',
  summaryForAgent: 'Commit file changes to a branch your task created (git data API, fast-forward only). content=null deletes a file.',
  input: z.object({
    repo, branch: branchName, message: z.string().min(1).max(5000),
    files: z.array(z.object({ path: z.string().min(1).max(1000), content: z.string().max(5_000_000).nullable(), mode: z.enum(['100644', '100755']).optional() }).strict()).min(1).max(200),
    expected_head_sha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  }).strict(),
  effects: ['network', 'mutates_target'], sideEffectClass: 'SE2', riskLevel: 'medium',
  backends: githubBackends, timeoutMs: 60_000, retry: NO_RETRY, toolset: 'scm_write',
  ownership: { requires: { kind: 'branch', ref: (a) => `${String(a['repo'])}:${String(a['branch'])}` } },
});

export const prOpen = defineTool({
  toolId: 'github.pr_open', capability: 'pr.open', version: '1.0.0',
  summaryForAgent: 'Open a pull request from a branch your task created.',
  input: z.object({ repo, head: branchName, base: branchName.optional(), title: z.string().min(1).max(256), body: z.string().max(60_000).optional(), draft: z.boolean().optional() }).strict(),
  effects: ['network', 'mutates_target'], sideEffectClass: 'SE2', riskLevel: 'medium',
  backends: githubBackends, timeoutMs: 20_000, retry: NO_RETRY, toolset: 'scm_write',
  ownership: {
    requires: { kind: 'branch', ref: (a) => `${String(a['repo'])}:${String(a['head'])}` },
    creates: { kind: 'pr', ref: (a, items) => { const n = (items[0] as { number?: number } | undefined)?.number; return n ? `${String(a['repo'])}#${n}` : undefined; }, ttlMs: 14 * DAY },
  },
});

export const prComment = defineTool({
  toolId: 'github.pr_comment', capability: 'pr.comment', version: '1.0.0',
  summaryForAgent: 'Add a comment to a pull request or issue.',
  input: z.object({ repo, number: z.number().int().positive(), body: z.string().min(1).max(60_000) }).strict(),
  effects: ['network', 'mutates_target'], sideEffectClass: 'SE2', riskLevel: 'low',
  backends: githubBackends, timeoutMs: 20_000, retry: NO_RETRY, toolset: 'scm_write',
});

/**
 * SDLC stage 5 (Development → Pull Request): open — or find — THE pull request of a work item's result branch, which
 * the harness pushed to `msn/…` (MSN_HARNESS_RESULT_PUSH). System callers only (`callers: 'system'`: the platform on
 * behalf of the orchestrator, principal `system:platform`); agents keep `github.pr_open`, whose ownership guard
 * (branch created by the same task) is unchanged. The head is restricted to `msn/` branches instead of an ownership
 * record: the branch is pushed by the harness host, not created through a tool. Lookup-or-create ⇒ idempotent (one
 * open PR per head branch; GitHub itself refuses a duplicate), so no idempotency key is needed. Policy still applies
 * (SE2: `ask` ⇒ APPROVAL_REQUIRED, which the platform records as skipped). No ownership record ⇒ never reaped by GC.
 */
export const resultPrOpen = defineTool({
  toolId: 'github.result_pr', capability: 'pr.publish_result', version: '1.0.0',
  summaryForAgent: 'System only: open or reuse the pull request of a work item result branch (msn/…).',
  input: z.object({
    repo, head: branchName.regex(/^msn\//, 'result branches live under msn/'), base: branchName.optional(), title: z.string().min(1).max(256),
    body: z.string().max(60_000).optional(), draft: z.boolean().optional(),
  }).strict(),
  effects: ['network', 'mutates_target', 'idempotent'], sideEffectClass: 'SE2', riskLevel: 'medium',
  backends: githubBackends, timeoutMs: 30_000, retry: NO_RETRY, toolset: 'system', callers: 'system',
});

/**
 * SDLC stage 5/7 (human approval before merge): review state of THE result pull request — who approved its current head,
 * who requests changes, merged or not. System callers only (the platform's GQ gate refresh, principal `system:platform`).
 */
export const prReviews = defineTool({
  toolId: 'github.pr_reviews', capability: 'pr.reviews', version: '1.0.0',
  summaryForAgent: 'System only: state and human reviews (approvals on the current head, changes requested) of a pull request.',
  input: z.object({ repo, number: z.number().int().positive() }).strict(),
  effects: ['network', 'carries_target_content'], sideEffectClass: 'SE0', riskLevel: 'low',
  backends: githubBackends, timeoutMs: 20_000, retry: READ_RETRY, toolset: 'system', callers: 'system',
});

/** CI evidence of the result PR head: GitHub check runs + combined commit status, aggregated (passed | failed | pending | none). */
export const prChecks = defineTool({
  toolId: 'github.pr_checks', capability: 'pr.checks', version: '1.0.0',
  summaryForAgent: 'System only: CI check runs and commit statuses of a pull request head (or a ref), aggregated.',
  input: z.object({ repo, number: z.number().int().positive().optional(), ref: z.string().min(1).max(250).optional() }).strict()
    .refine((a) => a.number !== undefined || a.ref !== undefined, 'number or ref is required'),
  effects: ['network', 'carries_target_content'], sideEffectClass: 'SE0', riskLevel: 'low',
  backends: githubBackends, timeoutMs: 30_000, retry: READ_RETRY, toolset: 'system', callers: 'system',
});

/**
 * The lifecycle's merge gate (workflow version wil-merge-result): merge THE result pull request of a work item after
 * its release approval. System callers only; the operation itself re-checks what the platform already gated (open,
 * `msn/` head, head == approved sha, ≥ min_approvals human approvals on that head, no changes requested, CI neither
 * failing nor pending) and refuses with CONFLICT otherwise. Idempotent (already merged ⇒ the merge commit), so no
 * idempotency key is needed. SE2 like `github.result_pr`: the human release approval that precedes it IS the
 * approval of this change to the default branch; a policy `ask` / deny still stops it (the lifecycle escalates).
 */
export const prMerge = defineTool({
  toolId: 'github.pr_merge', capability: 'pr.merge_result', version: '1.0.0',
  summaryForAgent: 'System only: merge a work item result pull request once approvals and CI are satisfied.',
  input: z.object({
    repo, number: z.number().int().positive(), sha: z.string().regex(/^[0-9a-f]{40}$/, '40-hex commit sha').optional(),
    merge_method: z.enum(['squash', 'merge', 'rebase']).optional(), min_approvals: z.number().int().min(0).max(10).optional(),
    require_ci: z.boolean().optional(), commit_title: z.string().min(1).max(256).optional(),
  }).strict(),
  effects: ['network', 'mutates_target', 'idempotent'], sideEffectClass: 'SE2', riskLevel: 'high',
  backends: githubBackends, timeoutMs: 45_000, retry: NO_RETRY, toolset: 'system', callers: 'system',
});

// ---------------------------------------------------------------- tracker
export const issueSearch = defineTool({
  toolId: 'jira.issue_search', capability: 'issue.search', version: '1.0.0',
  summaryForAgent: 'Search Jira issues with JQL.',
  input: z.object({ jql: z.string().min(1).max(2000), limit: z.number().int().min(1).max(100).optional() }).strict(),
  effects: ['network', 'carries_target_content'], sideEffectClass: 'SE0', riskLevel: 'low',
  backends: [{ id: BACKEND_IDS.jira, trust: 'high', posture: 2 }], timeoutMs: 15_000, retry: READ_RETRY, toolset: 'tracker',
});

export const issueComment = defineTool({
  toolId: 'jira.issue_comment', capability: 'issue.comment', version: '1.0.0',
  summaryForAgent: 'Add a comment to a Jira issue.',
  input: z.object({ key: issueKey, body: z.string().min(1).max(30_000) }).strict(),
  effects: ['network', 'mutates_target'], sideEffectClass: 'SE2', riskLevel: 'low',
  backends: [{ id: BACKEND_IDS.jira, trust: 'high', posture: 2 }], timeoutMs: 15_000, retry: NO_RETRY, toolset: 'tracker',
});

export const issueTransition = defineTool({
  toolId: 'jira.issue_transition', capability: 'issue.transition', version: '1.0.0',
  summaryForAgent: 'Move a Jira issue through a workflow transition (by transition id, name or target status).',
  input: z.object({ key: issueKey, transition: z.string().min(1).max(200), comment: z.string().max(30_000).optional() }).strict(),
  effects: ['network', 'mutates_target'], sideEffectClass: 'SE2', riskLevel: 'medium',
  backends: [{ id: BACKEND_IDS.jira, trust: 'high', posture: 2 }], timeoutMs: 15_000, retry: NO_RETRY, toolset: 'tracker',
});

// ---------------------------------------------------------------- ci
export const ciDispatch = defineTool({
  toolId: 'ci.gha_dispatch', capability: 'ci.dispatch', version: '1.0.0',
  summaryForAgent: 'Trigger a GitHub Actions workflow (workflow_dispatch) on a ref.',
  input: z.object({ repo, workflow: z.string().min(1).max(200), ref: z.string().min(1).max(250), inputs: z.record(z.string(), z.string()).optional() }).strict(),
  effects: ['network', 'mutates_target'], sideEffectClass: 'SE2', riskLevel: 'medium',
  backends: [{ id: BACKEND_IDS.githubActions, trust: 'high', posture: 2 }], timeoutMs: 20_000, retry: NO_RETRY, toolset: 'ci',
});

export const ciRunStatus = defineTool({
  toolId: 'ci.gha_run_status', capability: 'ci.run_status', version: '1.0.0',
  summaryForAgent: 'Get a GitHub Actions run by id, or the latest runs of a workflow (optionally per branch).',
  input: z.object({ repo, run_id: z.number().int().positive().optional(), workflow: z.string().max(200).optional(), branch: z.string().max(250).optional(), limit: z.number().int().min(1).max(20).optional() })
    .strict().refine((a) => a.run_id !== undefined || !!a.workflow, 'run_id or workflow is required'),
  effects: ['network'], sideEffectClass: 'SE0', riskLevel: 'low',
  backends: [{ id: BACKEND_IDS.githubActions, trust: 'high', posture: 2 }], timeoutMs: 15_000, retry: READ_RETRY, toolset: 'ci',
});

// ---------------------------------------------------------------- browser
export const browserQa = defineTool({
  toolId: 'browser.playwright_qa', capability: 'browser.qa', version: '1.0.0',
  summaryForAgent: 'Run a Playwright QA pass (viewports 390/768/1440, a11y floor, optional steps) in the attested harness sandbox.',
  input: z.object({
    url: z.string().url().max(2000), viewports: z.array(z.number().int().min(200).max(4000)).max(6).optional(), a11y: z.boolean().optional(),
    steps: z.array(z.object({ action: z.enum(['goto', 'click', 'fill', 'expect_text', 'screenshot']), selector: z.string().max(500).optional(), value: z.string().max(5000).optional() }).strict()).max(100).optional(),
  }).strict(),
  effects: ['network', 'launches_process', 'carries_target_content'], sideEffectClass: 'SE1', riskLevel: 'medium',
  backends: [{ id: BACKEND_IDS.playwright, trust: 'high', posture: 2 }], timeoutMs: 180_000, retry: NO_RETRY, toolset: 'browser',
});

export const BUILTIN_TOOLS: readonly ToolSpec[] = [
  repoRead, codeSearch, webFetch, webSearch, issueGet, prGet, prFiles,
  branchCreate, commit, prOpen, prComment, resultPrOpen, prReviews, prChecks, prMerge,
  issueSearch, issueComment, issueTransition,
  ciDispatch, ciRunStatus,
  browserQa,
];
