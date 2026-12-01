/**
 * GitHub operations (repo content read, code search, branch create, commit via the git data API, open PR, PR comment,
 * Actions workflow dispatch + run status, reapers). Transport-agnostic: the same code runs over the App HTTP transport
 * and the gh CLI fallback.
 */
import { GatewayError } from '../../core/errors.js';
import { need, str } from '../http.js';
import type { GitHubTransport } from './transport.js';

export type GitHubOp = (t: GitHubTransport, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown[]>;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export function repoOf(args: Record<string, unknown>): string {
  const repo = need(args, 'repo');
  if (!REPO_RE.test(repo)) throw new GatewayError('BAD_INPUT', `repo must be "owner/name", got '${repo}'`);
  return repo;
}
const encPath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

interface ContentFile { type: string; path: string; sha: string; size: number; content?: string; encoding?: string; html_url?: string }

export const readContent: GitHubOp = async (t, args, signal) => {
  const repo = repoOf(args);
  const path = String(args['path'] ?? '').replace(/^\/+/, '');
  const r = await t.call<ContentFile | ContentFile[]>(repo, { method: 'GET', path: `/repos/${repo}/contents/${encPath(path)}`, query: { ref: str(args['ref']) } }, signal);
  if (Array.isArray(r)) return r.map((e) => ({ type: e.type, path: e.path, sha: e.sha, size: e.size }));
  if (r.type !== 'file') return [{ type: r.type, path: r.path, sha: r.sha }];
  const text = r.encoding === 'base64' && r.content ? Buffer.from(r.content, 'base64').toString('utf8') : (r.content ?? '');
  return [{ type: 'file', repo, path: r.path, sha: r.sha, size: r.size, content: text }];
};

export const codeSearch: GitHubOp = async (t, args, signal) => {
  const repo = repoOf(args);
  const q = need(args, 'query');
  const perPage = Math.min(Number(args['limit'] ?? 30) || 30, 100);
  const r = await t.call<{ total_count: number; items: { name: string; path: string; sha: string; html_url: string; text_matches?: { fragment: string }[] }[] }>(repo, {
    method: 'GET', path: '/search/code', query: { q: `${q} repo:${repo}`, per_page: perPage }, accept: 'application/vnd.github.text-match+json',
  }, signal);
  return (r?.items ?? []).map((i) => ({ repo, path: i.path, sha: i.sha, url: i.html_url, fragments: (i.text_matches ?? []).map((m) => m.fragment) }));
};

async function headSha(t: GitHubTransport, repo: string, branch: string, signal?: AbortSignal): Promise<string> {
  const r = await t.call<{ object: { sha: string } }>(repo, { method: 'GET', path: `/repos/${repo}/git/ref/heads/${encPath(branch)}` }, signal);
  return r.object.sha;
}

export const branchCreate: GitHubOp = async (t, args, signal) => {
  const repo = repoOf(args);
  const branch = need(args, 'branch');
  let from = str(args['from_ref']);
  if (!from) from = (await t.call<{ default_branch: string }>(repo, { method: 'GET', path: `/repos/${repo}` }, signal)).default_branch;
  const sha = /^[0-9a-f]{40}$/.test(from) ? from : await headSha(t, repo, from, signal);
  const r = await t.call<{ ref: string; object: { sha: string } }>(repo, { method: 'POST', path: `/repos/${repo}/git/refs`, body: { ref: `refs/heads/${branch}`, sha } }, signal);
  return [{ repo, branch, ref: r.ref, sha: r.object.sha, from }];
};

interface FileChange { path: string; content?: string | null; mode?: string }

/** Commit via the git data API: blobs → tree (on base_tree) → commit → fast-forward ref update (never forced). */
export const commitFiles: GitHubOp = async (t, args, signal) => {
  const repo = repoOf(args);
  const branch = need(args, 'branch');
  const message = need(args, 'message');
  const files = args['files'] as FileChange[] | undefined;
  if (!Array.isArray(files) || !files.length) throw new GatewayError('BAD_INPUT', 'files must be a non-empty array');
  const parent = await headSha(t, repo, branch, signal);
  const expected = str(args['expected_head_sha']);
  if (expected && expected !== parent) throw new GatewayError('CONFLICT', `branch ${branch} moved: head ${parent} ≠ expected ${expected}`);
  const parentCommit = await t.call<{ tree: { sha: string } }>(repo, { method: 'GET', path: `/repos/${repo}/git/commits/${parent}` }, signal);
  const tree: { path: string; mode: string; type: 'blob'; sha: string | null }[] = [];
  for (const f of files) {
    if (!f.path || f.path.startsWith('/') || f.path.split('/').includes('..')) throw new GatewayError('BAD_INPUT', `invalid path '${f.path}'`);
    if (f.content === null || f.content === undefined) { tree.push({ path: f.path, mode: '100644', type: 'blob', sha: null }); continue; } // deletion
    const blob = await t.call<{ sha: string }>(repo, { method: 'POST', path: `/repos/${repo}/git/blobs`, body: { content: f.content, encoding: 'utf-8' } }, signal);
    tree.push({ path: f.path, mode: f.mode ?? '100644', type: 'blob', sha: blob.sha });
  }
  const newTree = await t.call<{ sha: string }>(repo, { method: 'POST', path: `/repos/${repo}/git/trees`, body: { base_tree: parentCommit.tree.sha, tree } }, signal);
  const commit = await t.call<{ sha: string; html_url?: string }>(repo, { method: 'POST', path: `/repos/${repo}/git/commits`, body: { message, tree: newTree.sha, parents: [parent] } }, signal);
  await t.call(repo, { method: 'PATCH', path: `/repos/${repo}/git/refs/heads/${encPath(branch)}`, body: { sha: commit.sha, force: false } }, signal);
  return [{ repo, branch, commit_sha: commit.sha, parent_sha: parent, tree_sha: newTree.sha, files: files.map((f) => f.path) }];
};

export const prOpen: GitHubOp = async (t, args, signal) => {
  const repo = repoOf(args);
  const head = need(args, 'head');
  let base = str(args['base']);
  if (!base) base = (await t.call<{ default_branch: string }>(repo, { method: 'GET', path: `/repos/${repo}` }, signal)).default_branch;
  const r = await t.call<{ number: number; html_url: string; state: string; head: { sha: string } }>(repo, {
    method: 'POST', path: `/repos/${repo}/pulls`, body: { title: need(args, 'title'), head, base, body: str(args['body']) ?? '', draft: args['draft'] === true },
  }, signal);
  return [{ repo, number: r.number, url: r.html_url, state: r.state, head, base, head_sha: r.head?.sha }];
};

export const prComment: GitHubOp = async (t, args, signal) => {
  const repo = repoOf(args);
  const n = Number(args['number']);
  if (!Number.isInteger(n) || n <= 0) throw new GatewayError('BAD_INPUT', 'number must be a positive integer');
  const r = await t.call<{ id: number; html_url: string }>(repo, { method: 'POST', path: `/repos/${repo}/issues/${n}/comments`, body: { body: need(args, 'body') } }, signal);
  return [{ repo, number: n, comment_id: r.id, url: r.html_url }];
};

function prNumber(args: Record<string, unknown>): number {
  const n = Number(args['number']);
  if (!Number.isInteger(n) || n <= 0) throw new GatewayError('BAD_INPUT', 'number must be a positive integer');
  return n;
}

/** pulls.get — PR metadata (reviews module: change-set title, author, head/base SHAs). */
export const prGet: GitHubOp = async (t, args, signal) => {
  const repo = repoOf(args);
  const n = prNumber(args);
  const r = await t.call<{ number: number; title: string; state: string; html_url: string; user?: { login?: string }; draft?: boolean; merged?: boolean; body?: string | null;
    head: { sha: string; ref: string }; base: { sha: string; ref: string }; additions?: number; deletions?: number; changed_files?: number; created_at?: string; updated_at?: string }>(
    repo, { method: 'GET', path: `/repos/${repo}/pulls/${n}` }, signal);
  return [{
    repo, number: r.number, title: r.title, state: r.state, url: r.html_url, author: r.user?.login ?? '', draft: r.draft === true, merged: r.merged === true, body: r.body ?? '',
    head_sha: r.head?.sha, head_ref: r.head?.ref, base_sha: r.base?.sha, base_ref: r.base?.ref, additions: r.additions ?? 0, deletions: r.deletions ?? 0,
    changed_files: r.changed_files ?? 0, created_at: r.created_at ?? '', updated_at: r.updated_at ?? '',
  }];
};

/** pulls.listFiles — one page of changed files with their unified `patch` (absent for binary / very large files). */
export const prFiles: GitHubOp = async (t, args, signal) => {
  const repo = repoOf(args);
  const n = prNumber(args);
  const page = Math.max(1, Number(args['page'] ?? 1) || 1);
  const perPage = Math.min(Math.max(1, Number(args['per_page'] ?? 30) || 30), 100);
  const r = await t.call<{ filename: string; previous_filename?: string; status: string; additions: number; deletions: number; changes: number; patch?: string; sha?: string }[]>(
    repo, { method: 'GET', path: `/repos/${repo}/pulls/${n}/files`, query: { page, per_page: perPage } }, signal);
  return (r ?? []).map((f) => ({
    repo, number: n, filename: f.filename, ...(f.previous_filename ? { previous_filename: f.previous_filename } : {}), status: f.status, additions: f.additions,
    deletions: f.deletions, changes: f.changes, ...(typeof f.patch === 'string' ? { patch: f.patch } : {}), ...(f.sha ? { sha: f.sha } : {}),
  }));
};

export const workflowDispatch: GitHubOp = async (t, args, signal) => {
  const repo = repoOf(args);
  const workflow = need(args, 'workflow');
  const ref = need(args, 'ref');
  await t.call(repo, { method: 'POST', path: `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, body: { ref, inputs: (args['inputs'] as Record<string, string> | undefined) ?? {} } }, signal);
  return [{ repo, workflow, ref, dispatched: true }];
};

interface Run { id: number; name: string; status: string; conclusion: string | null; head_branch: string; head_sha: string; html_url: string; created_at: string; updated_at: string; run_attempt?: number }
const runItem = (repo: string, r: Run) => ({
  repo, run_id: r.id, name: r.name, status: r.status, conclusion: r.conclusion, branch: r.head_branch, head_sha: r.head_sha, url: r.html_url,
  created_at: r.created_at, updated_at: r.updated_at, attempt: r.run_attempt ?? 1,
});

export const runStatus: GitHubOp = async (t, args, signal) => {
  const repo = repoOf(args);
  if (args['run_id'] !== undefined) {
    const r = await t.call<Run>(repo, { method: 'GET', path: `/repos/${repo}/actions/runs/${Number(args['run_id'])}` }, signal);
    return [runItem(repo, r)];
  }
  const workflow = need(args, 'workflow');
  const r = await t.call<{ workflow_runs: Run[] }>(repo, {
    method: 'GET', path: `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs`, query: { branch: str(args['branch']), per_page: Number(args['limit'] ?? 5) },
  }, signal);
  return (r?.workflow_runs ?? []).map((x) => runItem(repo, x));
};

/** Reapers used by ownership GC ("delete only what you created"). External refs: "owner/repo:branch", "owner/repo#123". */
export async function deleteBranch(t: GitHubTransport, externalRef: string): Promise<void> {
  const [repo, branch] = externalRef.split(':');
  if (!repo || !branch) throw new Error(`bad branch ref ${externalRef}`);
  try {
    await t.call(repo, { method: 'DELETE', path: `/repos/${repo}/git/refs/heads/${encPath(branch)}` });
  } catch (e) {
    if (e instanceof GatewayError && (e.code === 'NOT_FOUND' || e.code === 'BAD_INPUT')) return; // already gone
    throw e;
  }
}
export async function closePr(t: GitHubTransport, externalRef: string): Promise<void> {
  const [repo, num] = externalRef.split('#');
  if (!repo || !num) throw new Error(`bad pr ref ${externalRef}`);
  await t.call(repo, { method: 'PATCH', path: `/repos/${repo}/pulls/${Number(num)}`, body: { state: 'closed' } });
}
