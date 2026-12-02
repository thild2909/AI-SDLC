/** GitHub ToolBackends: `github_app` (App HTTP), `gh_cli` (fallback, same App identity), `github_actions` (CI). */
import { GatewayError } from '../../core/errors.js';
import { fingerprintHash } from '../../core/health.js';
import type { BackendInvocationContext, ToolBackend } from '../../core/types.js';
import type { GitHubAppAuth } from './app-auth.js';
import {
  branchCreate, codeSearch, commitFiles, prChecks, prComment, prFiles, prGet, prMerge, prOpen, prReviews, readContent, resultPrOpen, runStatus, workflowDispatch, type GitHubOp,
} from './operations.js';
import type { GhCliTransport, GitHubTransport, ProcRunner } from './transport.js';

/** Tool id → operation. Tool ids are defined in src/tools/catalog.ts. */
export const GITHUB_REPO_OPS: Readonly<Record<string, GitHubOp>> = {
  'github.repo_read': readContent,
  'github.code_search': codeSearch,
  'github.branch_create': branchCreate,
  'github.commit': commitFiles,
  'github.pr_open': prOpen,
  'github.result_pr': resultPrOpen,
  'github.pr_reviews': prReviews,
  'github.pr_checks': prChecks,
  'github.pr_merge': prMerge,
  'github.pr_comment': prComment,
  'github.pr_get': prGet,
  'github.pr_files': prFiles,
};
export const GITHUB_CI_OPS: Readonly<Record<string, GitHubOp>> = {
  'ci.gha_dispatch': workflowDispatch,
  'ci.gha_run_status': runStatus,
};

export class GitHubBackend implements ToolBackend {
  constructor(
    readonly id: string,
    private readonly transport: GitHubTransport,
    private readonly ops: Readonly<Record<string, GitHubOp>>,
    private readonly probe: () => Promise<unknown[]>,
    private readonly fp: string,
  ) {}

  async invoke(args: Record<string, unknown>, ctx: BackendInvocationContext): Promise<unknown[]> {
    const op = this.ops[ctx.toolId];
    if (!op) throw new GatewayError('BAD_INPUT', `backend ${this.id} does not implement ${ctx.toolId}`);
    return op(this.transport, args, ctx.signal);
  }
  liveTest(): Promise<unknown[]> { return this.probe(); }
  fingerprint(): string { return this.fp; }
}

export function githubAppBackend(id: string, auth: GitHubAppAuth, transport: GitHubTransport, ops: Readonly<Record<string, GitHubOp>>): GitHubBackend {
  return new GitHubBackend(id, transport, ops, async () => [await auth.app()], `${id}@${fingerprintHash('github-app', auth.config.appId, auth.apiBase, 1)}`);
}

export function ghCliBackend(auth: GitHubAppAuth, transport: GhCliTransport, run: ProcRunner, ghPath = 'gh'): GitHubBackend {
  return new GitHubBackend('gh_cli', transport, GITHUB_REPO_OPS, async () => {
    const r = await run(ghPath, ['--version'], { env: {} });
    if (r.code !== 0) throw new GatewayError('UPSTREAM_BROKEN', 'gh --version failed');
    const line = r.stdout.split('\n')[0]?.trim();
    return line ? [{ version: line }] : [];
  }, `gh_cli@${fingerprintHash('gh-cli', ghPath, auth.config.appId, auth.apiBase, 1)}`);
}
