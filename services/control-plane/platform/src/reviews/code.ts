/**
 * Code browser of a change set (console /reviews/projects/[id]): the repository tree and full file contents at the
 * change set's head, read through the Tool Gateway (`repo.read`, reviewer role — GitHub credentials stay in the
 * gateway). Pure helpers here (unit-tested); ReviewService.codeTree / codeFile do the I/O.
 *
 * Content resolution for a file of the diff (the diff is the authority for what changed):
 *  - added    → the diff holds the whole file;
 *  - deleted  → the diff holds the whole old file;
 *  - modified / renamed → the file at the head commit when it is on GitHub AND matches the diff's new side; else the
 *    file at the base (commit or default branch) with the hunks applied — refused if the hunks do not apply.
 * Files outside the diff are read at the first ref that exists (head → base → default branch).
 * Repository content is untrusted DATA: returned as text only, never interpreted.
 */
import { PlatformError } from '../common/errors.js';
import type { DiffFile, DiffHunk } from './diff.js';
import { githubRepoOf } from './result-pr.js';

export const MAX_FILE_CHARS = 1_000_000;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface RepoRef { provider: string; externalRef: string; defaultBranch: string }
export interface CodeEntry { type: 'file' | 'dir'; path: string; size: number | null }

/** Path inside the repository: relative, no `..` / NUL / backslash; '' is the root. */
export function safeRepoPath(p: string): string {
  const s = p.trim().replace(/^\/+|\/+$/g, '');
  if (s.length > 1000 || /\0|\\/.test(s) || s.split('/').some((seg) => seg === '..' || seg === '.')) throw new PlatformError('BAD_INPUT', 'invalid repository path');
  return s;
}

/** `owner/name` + default branch of the GitHub repository holding a change set's code; null when none is known. */
export function repoOfChangeSet(cs: { source: string; sourceRef: string }, repos: readonly RepoRef[]): { repo: string; defaultBranch: string | null } | null {
  if (cs.source === 'github_pr') {
    const repo = cs.sourceRef.split('#')[0] ?? '';
    if (REPO_RE.test(repo)) return { repo, defaultBranch: repos.find((r) => normalRepo(r) === repo)?.defaultBranch ?? null };
  }
  for (const r of repos) {
    const repo = normalRepo(r);
    if (repo) return { repo, defaultBranch: r.defaultBranch || null };
  }
  return null;
}
function normalRepo(r: RepoRef): string | undefined {
  if (r.provider !== 'github') return undefined;
  const ref = r.externalRef.trim();
  return REPO_RE.test(ref) ? ref : githubRepoOf(ref);
}

/** Refs to try, in order, without duplicates or blanks. */
export const refCandidates = (...refs: (string | null | undefined)[]): string[] => [...new Set(refs.map((r) => (r ?? '').trim()).filter(Boolean))];

const splitLines = (text: string) => { const ls = text.split('\n'); if (ls.length && ls[ls.length - 1] === '') ls.pop(); return ls; };
const same = (a: string | undefined, b: string) => a !== undefined && a.replace(/\r$/, '') === b.replace(/\r$/, '');

/** The old file with the hunks applied; null when a context / deleted line does not match (wrong base). */
export function applyHunks(oldText: string, hunks: readonly DiffHunk[]): string | null {
  const old = splitLines(oldText);
  const out: string[] = [];
  let pos = 0;
  for (const h of hunks) {
    const start = h.oldLines === 0 ? h.oldStart : h.oldStart - 1;
    if (start < pos || start > old.length) return null;
    while (pos < start) out.push(old[pos++]!);
    for (const l of h.lines) {
      if (l.kind === 'add') { out.push(l.text); continue; }
      if (!same(old[pos], l.text)) return null;
      if (l.kind === 'context') out.push(old[pos]!);
      pos++;
    }
  }
  while (pos < old.length) out.push(old[pos++]!);
  return out.join('\n') + (out.length ? '\n' : '');
}

/** True when every context / added line of the hunks is at its new line number in `newText`. */
export function matchesNewSide(newText: string, hunks: readonly DiffHunk[]): boolean {
  const ls = splitLines(newText);
  return hunks.every((h) => h.lines.every((l) => l.kind === 'del' || (l.newLine !== null && same(ls[l.newLine - 1], l.text))));
}

/** Whole text of one side of a file the diff holds entirely (added: new side, deleted: old side). */
export function wholeSide(f: Pick<DiffFile, 'hunks'>, side: 'new' | 'old'): string {
  const ls = f.hunks.flatMap((h) => h.lines.filter((l) => l.kind === 'context' || l.kind === (side === 'new' ? 'add' : 'del')).map((l) => l.text));
  return ls.length ? ls.join('\n') + '\n' : '';
}

/** Directory listing items of `repo.read` → entries (files and folders only), folders first. */
export function toEntries(items: readonly Record<string, unknown>[]): CodeEntry[] {
  return items
    .filter((i) => (i.type === 'file' || i.type === 'dir') && typeof i.path === 'string')
    .map((i) => ({ type: i.type as 'file' | 'dir', path: String(i.path), size: typeof i.size === 'number' ? i.size : null }))
    .sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === 'dir' ? -1 : 1));
}

/** File text from a `repo.read` result: binary content (NUL bytes) is not returned; long files are cut. */
export function fileText(content: string): { content: string; binary: boolean; truncated: boolean } {
  if (content.includes('\0')) return { content: '', binary: true, truncated: false };
  return content.length > MAX_FILE_CHARS ? { content: content.slice(0, MAX_FILE_CHARS), binary: false, truncated: true } : { content, binary: false, truncated: false };
}
