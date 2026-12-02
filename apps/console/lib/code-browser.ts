/**
 * Code browser view logic (pure; unit-tested): change sets grouped into project cards for /reviews, the file tree of a
 * change set merged with the repository listing (folders first), the lines shown in the code pane (diff-only or the
 * whole file with the change marked), the downloadable text of a file, and a small syntax tokenizer (text only, never HTML).
 */

// ------------------------------------------------------------------ projects

export interface CodeProject {
  projectId: string; name: string; changeSets: number; active: number; waitingForMe: number;
  additions: number; deletions: number; files: number; lastUpdated: string;
}

const OPEN = new Set(['open', 'changes_requested', 'approved']);

/** One card per project that has at least one change set (projects without code are not shown). */
export function codeProjects(
  items: readonly { projectId: string; status: string; needsMyReview: boolean; updatedAt: string; stats: { files: number; additions: number; deletions: number } }[],
  names: ReadonlyMap<string, string>,
): CodeProject[] {
  const by = new Map<string, CodeProject>();
  for (const c of items) {
    const p = by.get(c.projectId) ?? { projectId: c.projectId, name: names.get(c.projectId) ?? c.projectId, changeSets: 0, active: 0, waitingForMe: 0, additions: 0, deletions: 0, files: 0, lastUpdated: c.updatedAt };
    p.changeSets++;
    if (OPEN.has(c.status)) p.active++;
    if (c.needsMyReview) p.waitingForMe++;
    p.additions += c.stats.additions; p.deletions += c.stats.deletions; p.files += c.stats.files;
    if (c.updatedAt > p.lastUpdated) p.lastUpdated = c.updatedAt;
    by.set(c.projectId, p);
  }
  return sortProjects([...by.values()], 'recent', new Set());
}

export type ProjectSort = 'recent' | 'name';
/** Pinned first, then most recently updated (or by name). */
export function sortProjects<T extends { projectId: string; name: string; lastUpdated: string }>(ps: readonly T[], sort: ProjectSort, pinned: ReadonlySet<string>): T[] {
  return [...ps].sort((a, b) => Number(pinned.has(b.projectId)) - Number(pinned.has(a.projectId))
    || (sort === 'name' ? a.name.localeCompare(b.name) : b.lastUpdated.localeCompare(a.lastUpdated) || a.name.localeCompare(b.name)));
}

export const matchesQuery = (text: string, q: string) => !q.trim() || text.toLowerCase().includes(q.trim().toLowerCase());

// ------------------------------------------------------------------ tree

export interface TreeNode { name: string; path: string; kind: 'dir' | 'file' }

/**
 * Immediate children of folder `dir` ('' = root): the repository listing of that folder (when loaded) united with the
 * folders / files the change set touches under it (new files and folders are not in the repository yet). Folders
 * first, then files, each alphabetical.
 */
export function childrenOf(dir: string, changed: readonly string[], listing: readonly { type: 'file' | 'dir'; path: string }[] = []): TreeNode[] {
  const prefix = dir ? `${dir}/` : '';
  const by = new Map<string, TreeNode>();
  const add = (path: string, kind: 'dir' | 'file') => { if (!by.has(path)) by.set(path, { name: path.slice(prefix.length), path, kind }); };
  for (const e of listing) if (e.path.startsWith(prefix) && !e.path.slice(prefix.length).includes('/')) add(e.path, e.type);
  for (const p of changed) {
    if (!p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length);
    const i = rest.indexOf('/');
    if (i < 0) add(p, 'file'); else add(prefix + rest.slice(0, i), 'dir');
  }
  return [...by.values()].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
}

/** Every folder path above the given file (to expand the tree down to it). */
export function ancestorsOf(path: string): string[] {
  const parts = path.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

// ------------------------------------------------------------------ file content

interface DiffLine { kind: 'context' | 'add' | 'del'; text: string; oldLine: number | null; newLine: number | null }
interface DiffFile { status: string; binary?: boolean; newPath: string | null; oldPath: string | null; hunks: readonly { oldStart: number; oldLines: number; newStart: number; newLines: number; section?: string | null; lines: readonly DiffLine[] }[] }

export type CodeLine =
  | { kind: 'gap'; text: string }
  | { kind: 'context' | 'add' | 'del'; num: number; text: string };

/**
 * Lines for the code pane. A new file is its whole content (plain lines). Otherwise the changed regions: a `gap` row
 * marks lines that are not part of the diff, deletions keep their old line number, everything else the new one.
 */
export function codeLines(f: DiffFile): CodeLine[] {
  const whole = f.status === 'added';
  const out: CodeLine[] = [];
  let next = 1;
  for (const h of f.hunks) {
    if (!whole && h.newStart > next) out.push({ kind: 'gap', text: next === 1 ? `Lines 1–${h.newStart - 1} unchanged` : `Lines ${next}–${h.newStart - 1} unchanged` });
    for (const l of h.lines) {
      if (l.kind === 'del') out.push({ kind: 'del', num: l.oldLine ?? 0, text: l.text });
      else out.push({ kind: whole ? 'context' : l.kind, num: l.newLine ?? 0, text: l.text });
    }
    next = h.newStart + h.newLines;
  }
  return out;
}

/**
 * The whole file (`content` = its new side) with the change marked: lines the change set added are `add`, removed
 * lines are inserted as `del` where they were. A deleted file (`content` = its old side) is all `del`.
 */
export function mergeFull(content: string, f: DiffFile): CodeLine[] {
  const lines = content.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (f.status === 'deleted') return lines.map((text, i) => ({ kind: 'del', num: i + 1, text }));
  if (f.status === 'added') return lines.map((text, i) => ({ kind: 'context', num: i + 1, text }));
  const added = new Set<number>();
  const before = new Map<number, CodeLine[]>();
  for (const h of f.hunks) {
    let next = h.newStart;
    for (const l of h.lines) {
      if (l.kind === 'del') before.set(next, [...(before.get(next) ?? []), { kind: 'del', num: l.oldLine ?? 0, text: l.text }]);
      else { if (l.kind === 'add' && l.newLine) added.add(l.newLine); next = (l.newLine ?? next) + 1; }
    }
  }
  const out: CodeLine[] = [];
  lines.forEach((text, i) => { const n = i + 1; out.push(...(before.get(n) ?? []), { kind: added.has(n) ? 'add' : 'context', num: n, text }); });
  out.push(...[...before.entries()].filter(([n]) => n > lines.length).flatMap(([, ds]) => ds));
  return out;
}

/** Downloadable text of a whole file. */
export const wholeFile = (path: string, content: string) => ({ name: path.split('/').pop() || 'file', text: content, patch: false });

/** Downloadable text: the full file when the change set holds all of it (new file), else a unified patch of the file. */
export function fileDownload(f: DiffFile): { name: string; text: string; patch: boolean } {
  const path = f.newPath ?? f.oldPath ?? 'file';
  const base = path.split('/').pop() || 'file';
  if (f.status === 'added') return { name: base, text: f.hunks.flatMap((h) => h.lines.map((l) => l.text)).join('\n') + '\n', patch: false };
  const head = [`--- ${f.oldPath ? `a/${f.oldPath}` : '/dev/null'}`, `+++ ${f.newPath ? `b/${f.newPath}` : '/dev/null'}`];
  const body = f.hunks.flatMap((h) => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@${h.section ? ` ${h.section}` : ''}`,
    ...h.lines.map((l) => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${l.text}`)]);
  return { name: `${base}.patch`, text: [...head, ...body].join('\n') + '\n', patch: true };
}

// ------------------------------------------------------------------ syntax

export type TokenKind = 'plain' | 'keyword' | 'string' | 'comment' | 'number' | 'type' | 'punct';
export interface Token { kind: TokenKind; text: string }

const KEYWORDS = new Set(('import export from as default const let var function return if else for while do switch case break continue new class extends '
  + 'implements interface type enum public private protected static readonly async await yield try catch finally throw typeof instanceof in of void '
  + 'null undefined true false this super package func go defer struct map chan select range def lambda pass with elif None True False self fn pub '
  + 'mut impl use mod trait where match loop crate SELECT FROM WHERE INSERT INTO UPDATE DELETE CREATE TABLE ALTER INDEX AND OR NOT NULL PRIMARY KEY '
  + 'REFERENCES DEFAULT VALUES JOIN ON GROUP BY ORDER LIMIT RETURNING').split(' '));

export type CommentStyle = 'c' | 'hash' | 'sql' | 'none';
/** Comment syntax by file extension (markup and data files get no comment handling beyond strings). */
export function commentStyle(path: string): CommentStyle {
  const ext = path.toLowerCase().split('.').pop() ?? '';
  if (['py', 'sh', 'bash', 'yml', 'yaml', 'toml', 'rb', 'dockerfile', 'env', 'ini', 'conf'].includes(ext) || /(^|\/)(dockerfile|makefile)$/i.test(path)) return 'hash';
  if (ext === 'sql') return 'sql';
  if (['md', 'txt', 'json', 'lock', 'csv', 'svg', 'html', 'xml'].includes(ext)) return 'none';
  return 'c';
}

const TOKEN_RE = /("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|`(?:[^`\\]|\\.)*`?)|(\b\d[\d_]*(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)|(\s+)|([^\w\s"'`])/g;

/**
 * Tokenizes one line. `inBlock` says a `/* … *\/` comment is open from an earlier line; the returned `inBlock` carries
 * it to the next line.
 */
export function tokenize(line: string, style: CommentStyle, inBlock = false): { tokens: Token[]; inBlock: boolean } {
  const tokens: Token[] = [];
  let rest = line;
  if (inBlock) {
    const end = rest.indexOf('*/');
    if (end < 0) return { tokens: [{ kind: 'comment', text: line }], inBlock: true };
    tokens.push({ kind: 'comment', text: rest.slice(0, end + 2) });
    rest = rest.slice(end + 2);
  }
  let i = 0;
  while (i < rest.length) {
    const tail = rest.slice(i);
    const lineComment = (style === 'c' && tail.startsWith('//')) || (style === 'hash' && tail.startsWith('#')) || (style === 'sql' && tail.startsWith('--'));
    if (lineComment) { tokens.push({ kind: 'comment', text: tail }); return { tokens, inBlock: false }; }
    if ((style === 'c' || style === 'sql') && tail.startsWith('/*')) {
      const end = tail.indexOf('*/', 2);
      if (end < 0) { tokens.push({ kind: 'comment', text: tail }); return { tokens, inBlock: true }; }
      tokens.push({ kind: 'comment', text: tail.slice(0, end + 2) }); i += end + 2; continue;
    }
    TOKEN_RE.lastIndex = i;
    const m = TOKEN_RE.exec(rest);
    if (!m || m.index !== i) { tokens.push({ kind: 'plain', text: rest[i]! }); i++; continue; }
    const [text, str, num, word, , punct] = m;
    const kind: TokenKind = str ? 'string' : num ? 'number' : word ? (KEYWORDS.has(word) ? 'keyword' : /^[A-Z][a-z0-9]/.test(word) ? 'type' : 'plain') : punct ? 'punct' : 'plain';
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind && kind === 'plain') prev.text += text; else tokens.push({ kind, text });
    i += text.length;
  }
  return { tokens, inBlock: false };
}

// ------------------------------------------------------------------ live preview

export type PreviewDevice = 'desktop' | 'tablet' | 'mobile';
export type PreviewStatusName = 'preparing' | 'installing' | 'building' | 'starting' | 'ready' | 'failed' | 'stopped';
export const PREVIEW_STEPS = [
  { key: 'preparing', label: 'Getting the code' }, { key: 'installing', label: 'Installing' }, { key: 'building', label: 'Building' }, { key: 'starting', label: 'Starting' },
] as const;
/** Index of the current step (ready = past the last one). */
export const previewStepIndex = (s: string | undefined) => (s === 'ready' ? PREVIEW_STEPS.length : Math.max(0, PREVIEW_STEPS.findIndex((x) => x.key === s)));
export const previewIsActive = (s: string | undefined | null) => !!s && ['preparing', 'installing', 'building', 'starting', 'ready'].includes(s);
/** `https://<id>.<domain>` of a signed preview link (the access token is dropped). */
export function previewOrigin(accessUrl: string): string {
  try { return new URL(accessUrl).origin; } catch { return ''; }
}
export type BrowserView = 'code' | 'preview';
export const browserView = (v: string | null | undefined): BrowserView => (v === 'preview' ? 'preview' : 'code');
