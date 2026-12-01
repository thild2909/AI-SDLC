/**
 * Unified diff model for Code & Reviews (pure, server-side): `git diff` / GitHub patch text → files → hunks → numbered
 * lines (old/new line numbers, context/add/del), stats, rendering back to unified text, and applying a suggested patch
 * (written against the NEW side of the change) to produce a new revision. Diff content is untrusted data: it is only
 * parsed, never interpreted.
 */
import { PlatformError } from '../common/errors.js';

export type LineKind = 'context' | 'add' | 'del';
export interface DiffLine { kind: LineKind; text: string; oldLine: number | null; newLine: number | null; noNewline?: boolean }
export interface DiffHunk { oldStart: number; oldLines: number; newStart: number; newLines: number; section: string; lines: DiffLine[] }
export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied';
export interface DiffFile {
  oldPath: string | null; newPath: string | null; status: FileStatus; binary: boolean;
  oldMode?: string; newMode?: string; additions: number; deletions: number; hunks: DiffHunk[];
}
export interface DiffStats { files: number; additions: number; deletions: number }

export const DIFF_LIMITS = { maxBytes: 8 * 1024 * 1024, maxFiles: 3000, maxLinesPerFile: 50_000 } as const;

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;
const GIT_HEADER_RE = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/;

/** Path of a file (new path unless deleted). */
export const filePath = (f: Pick<DiffFile, 'oldPath' | 'newPath'>): string => f.newPath ?? f.oldPath ?? '';

function stripPrefix(p: string): string | null {
  let s = p.trim();
  const tab = s.indexOf('\t');
  if (tab >= 0) s = s.slice(0, tab); // `--- a/x\t2024-01-01 ...` (non-git diffs)
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  if (s === '/dev/null') return null;
  if (s.startsWith('a/') || s.startsWith('b/')) return s.slice(2);
  return s;
}

function newFile(oldPath: string | null, newPath: string | null): DiffFile {
  return { oldPath, newPath, status: 'modified', binary: false, additions: 0, deletions: 0, hunks: [] };
}

/** Parse unified diff text (git or plain). Throws BAD_INPUT on malformed hunks or when limits are exceeded. */
export function parseUnifiedDiff(text: string): DiffFile[] {
  if (Buffer.byteLength(text, 'utf8') > DIFF_LIMITS.maxBytes) throw new PlatformError('BAD_INPUT', `diff exceeds ${DIFF_LIMITS.maxBytes} bytes`, 'DIFF_TOO_LARGE');
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const files: DiffFile[] = [];
  let cur: DiffFile | undefined;
  let hunk: DiffHunk | undefined;
  let oldLeft = 0; let newLeft = 0; let oldNo = 0; let newNo = 0;
  const startFile = (f: DiffFile) => {
    if (files.length >= DIFF_LIMITS.maxFiles) throw new PlatformError('BAD_INPUT', `diff has more than ${DIFF_LIMITS.maxFiles} files`, 'DIFF_TOO_LARGE');
    files.push(f); cur = f; hunk = undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.endsWith('\r') ? lines[i]!.slice(0, -1) : lines[i]!;
    // inside a hunk: consume exactly the announced number of old/new lines (so "--- x" removed lines are not headers)
    if (hunk && cur && (oldLeft > 0 || newLeft > 0)) {
      const c = line[0];
      if (c === ' ' || (line === '' && oldLeft > 0 && newLeft > 0)) {
        hunk.lines.push({ kind: 'context', text: line.slice(1), oldLine: oldNo++, newLine: newNo++ }); oldLeft--; newLeft--; continue;
      }
      if (c === '-' && oldLeft > 0) { hunk.lines.push({ kind: 'del', text: line.slice(1), oldLine: oldNo++, newLine: null }); cur.deletions++; oldLeft--; continue; }
      if (c === '+' && newLeft > 0) { hunk.lines.push({ kind: 'add', text: line.slice(1), oldLine: null, newLine: newNo++ }); cur.additions++; newLeft--; continue; }
      if (c === '\\') { const last = hunk.lines[hunk.lines.length - 1]; if (last) last.noNewline = true; continue; }
      throw new PlatformError('BAD_INPUT', `malformed hunk in ${filePath(cur)}: expected ${oldLeft} old / ${newLeft} new more line(s) at diff line ${i + 1}`, 'DIFF_MALFORMED');
    }
    if (line.startsWith('\\') && hunk) { const last = hunk.lines[hunk.lines.length - 1]; if (last) last.noNewline = true; continue; }
    const git = GIT_HEADER_RE.exec(line);
    if (git) { startFile(newFile(git[1]!, git[2]!)); continue; }
    if (line.startsWith('--- ') && (!cur || cur.hunks.length > 0 || hunk === undefined) && lines[i + 1]?.startsWith('+++ ')) {
      const oldP = stripPrefix(line.slice(4)); const newP = stripPrefix(lines[i + 1]!.replace(/\r$/, '').slice(4));
      // a plain diff (no `diff --git` header) or a second file in a plain diff
      if (!cur || cur.hunks.length > 0) startFile(newFile(oldP, newP));
      cur!.oldPath = oldP; cur!.newPath = newP;
      if (oldP === null) cur!.status = 'added';
      if (newP === null) cur!.status = 'deleted';
      i++; continue;
    }
    if (!cur) continue; // preamble (commit message, `BASE <sha>` …)
    const m = HUNK_RE.exec(line);
    if (m) {
      hunk = { oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]), section: m[5] ?? '', lines: [] };
      if (hunk.oldLines + hunk.newLines > DIFF_LIMITS.maxLinesPerFile) throw new PlatformError('BAD_INPUT', `hunk too large in ${filePath(cur)}`, 'DIFF_TOO_LARGE');
      cur.hunks.push(hunk);
      oldLeft = hunk.oldLines; newLeft = hunk.newLines; oldNo = hunk.oldStart; newNo = hunk.newStart;
      continue;
    }
    if (line.startsWith('new file mode')) { cur.status = 'added'; cur.oldPath = null; cur.newMode = line.slice(14).trim(); continue; }
    if (line.startsWith('deleted file mode')) { cur.status = 'deleted'; cur.newPath = null; cur.oldMode = line.slice(18).trim(); continue; }
    if (line.startsWith('old mode ')) { cur.oldMode = line.slice(9).trim(); continue; }
    if (line.startsWith('new mode ')) { cur.newMode = line.slice(9).trim(); continue; }
    if (line.startsWith('rename from ')) { cur.status = 'renamed'; cur.oldPath = line.slice(12); continue; }
    if (line.startsWith('rename to ')) { cur.status = 'renamed'; cur.newPath = line.slice(10); continue; }
    if (line.startsWith('copy from ')) { cur.status = 'copied'; cur.oldPath = line.slice(10); continue; }
    if (line.startsWith('copy to ')) { cur.status = 'copied'; cur.newPath = line.slice(8); continue; }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') { cur.binary = true; continue; }
    // index, similarity index, dissimilarity index, literal/delta binary payload lines: ignored
  }
  if (hunk && cur && (oldLeft > 0 || newLeft > 0)) throw new PlatformError('BAD_INPUT', `truncated hunk in ${filePath(cur)} (${oldLeft} old / ${newLeft} new line(s) missing)`, 'DIFF_MALFORMED');
  return files;
}

export function diffStats(files: DiffFile[]): DiffStats {
  return { files: files.length, additions: files.reduce((n, f) => n + f.additions, 0), deletions: files.reduce((n, f) => n + f.deletions, 0) };
}

const quote = (p: string) => (/[\s"\\]/.test(p) ? `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : p);

/** Render files back to `git diff` text (round-trips parseUnifiedDiff). */
export function renderUnifiedDiff(files: DiffFile[]): string {
  const out: string[] = [];
  for (const f of files) {
    const a = f.oldPath ?? f.newPath ?? ''; const b = f.newPath ?? f.oldPath ?? '';
    out.push(`diff --git ${quote(`a/${a}`)} ${quote(`b/${b}`)}`);
    if (f.status === 'added') out.push(`new file mode ${f.newMode ?? '100644'}`);
    else if (f.status === 'deleted') out.push(`deleted file mode ${f.oldMode ?? '100644'}`);
    else if (f.oldMode && f.newMode && f.oldMode !== f.newMode) out.push(`old mode ${f.oldMode}`, `new mode ${f.newMode}`);
    if (f.status === 'renamed') out.push(`rename from ${f.oldPath}`, `rename to ${f.newPath}`);
    if (f.status === 'copied') out.push(`copy from ${f.oldPath}`, `copy to ${f.newPath}`);
    if (f.binary) { out.push(`Binary files ${f.oldPath ? quote(`a/${f.oldPath}`) : '/dev/null'} and ${f.newPath ? quote(`b/${f.newPath}`) : '/dev/null'} differ`); continue; }
    if (!f.hunks.length) continue;
    out.push(`--- ${f.oldPath ? quote(`a/${f.oldPath}`) : '/dev/null'}`, `+++ ${f.newPath ? quote(`b/${f.newPath}`) : '/dev/null'}`);
    for (const h of f.hunks) {
      out.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@${h.section ? ` ${h.section}` : ''}`);
      for (const l of h.lines) {
        out.push(`${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${l.text}`);
        if (l.noNewline) out.push('\\ No newline at end of file');
      }
    }
  }
  return out.length ? `${out.join('\n')}\n` : '';
}

/** Re-number one hunk's lines from its starts; returns the hunk with recomputed counts. */
function renumber(h: DiffHunk): DiffHunk {
  let o = h.oldStart; let n = h.newStart; let oc = 0; let nc = 0;
  const lines = h.lines.map((l) => {
    if (l.kind === 'context') { oc++; nc++; return { ...l, oldLine: o++, newLine: n++ }; }
    if (l.kind === 'del') { oc++; return { ...l, oldLine: o++, newLine: null }; }
    nc++; return { ...l, oldLine: null, newLine: n++ };
  });
  return { ...h, lines, oldLines: oc, newLines: nc };
}

/** Lines of the change visible on the new side (context + additions) with their index in the hunk. */
const newSide = (h: DiffHunk) => h.lines.map((l, idx) => ({ l, idx })).filter((x) => x.l.kind !== 'del');

export interface PatchApplication { files: DiffFile[]; path: string; hunksApplied: number }

/**
 * Applies a suggested patch (unified diff of ONE file, written against the new side of the change) to the change's
 * diff: lines the patch removes are dropped if they were additions of the change, or turned into deletions if they
 * were unchanged context; lines it adds become additions. The patch must apply to lines visible in the reviewed hunks.
 */
export function applySuggestedPatch(files: DiffFile[], patchText: string): PatchApplication {
  const patch = parseUnifiedDiff(patchText.endsWith('\n') ? patchText : `${patchText}\n`);
  if (patch.length !== 1) throw new PlatformError('BAD_INPUT', `a suggested patch must touch exactly one file (got ${patch.length})`, 'PATCH_INVALID');
  const p = patch[0]!;
  const path = filePath(p);
  const fi = files.findIndex((f) => f.newPath === path);
  if (fi < 0) throw new PlatformError('BAD_INPUT', `suggested patch targets ${path}, which is not a file on the new side of this change`, 'PATCH_NOT_APPLICABLE');
  const target = files[fi]!;
  if (target.binary) throw new PlatformError('BAD_INPUT', `${path} is binary`, 'PATCH_NOT_APPLICABLE');
  if (!p.hunks.length) throw new PlatformError('BAD_INPUT', 'suggested patch has no hunks', 'PATCH_INVALID');
  let hunks = target.hunks.map((h) => ({ ...h, lines: h.lines.map((l) => ({ ...l })) }));
  // apply bottom-up so earlier positions stay valid; new line numbers are recomputed at the end
  for (const ph of [...p.hunks].sort((a, b) => b.oldStart - a.oldStart)) {
    const before = ph.lines.filter((l) => l.kind !== 'add').map((l) => l.text);
    let placed = false;
    for (let hi = 0; hi < hunks.length && !placed; hi++) {
      const h = hunks[hi]!;
      const side = newSide(h);
      let start = -1;
      if (before.length === 0) {
        const at = side.findIndex((x) => x.l.newLine === ph.oldStart);
        if (at < 0 && !(ph.oldStart === 0 && h.newStart <= 1)) continue;
        const insertAt = at < 0 ? 0 : side[at]!.idx + 1;
        const add = ph.lines.map((l) => ({ kind: 'add' as const, text: l.text, oldLine: null, newLine: null }));
        hunks[hi] = { ...h, lines: [...h.lines.slice(0, insertAt), ...add, ...h.lines.slice(insertAt)] };
        placed = true; break;
      }
      const matches: number[] = [];
      for (let j = 0; j + before.length <= side.length; j++) if (before.every((t, k) => side[j + k]!.l.text === t)) matches.push(j);
      if (!matches.length) continue;
      start = matches.find((j) => side[j]!.l.newLine === ph.oldStart) ?? (matches.length === 1 ? matches[0]! : -1);
      if (start < 0) throw new PlatformError('BAD_INPUT', `suggested patch for ${path} matches ${matches.length} places near line ${ph.oldStart}; ambiguous`, 'PATCH_NOT_APPLICABLE');
      const out: DiffLine[] = h.lines.slice(0, side[start]!.idx);
      let i = side[start]!.idx;
      for (const pl of ph.lines) {
        if (pl.kind === 'add') { out.push({ kind: 'add', text: pl.text, oldLine: null, newLine: null }); continue; }
        while (h.lines[i]!.kind === 'del') out.push(h.lines[i++]!);
        const hl = h.lines[i++]!;
        if (pl.kind === 'context') out.push(hl);
        else if (hl.kind === 'context') out.push({ ...hl, kind: 'del', newLine: null }); // an unchanged line is now removed
        // else: an addition of the change is withdrawn → dropped entirely
      }
      out.push(...h.lines.slice(i));
      hunks[hi] = { ...h, lines: out };
      placed = true;
    }
    if (!placed) throw new PlatformError('BAD_INPUT', `suggested patch for ${path} does not apply to the reviewed lines (hunk @@ -${ph.oldStart},${ph.oldLines} @@)`, 'PATCH_NOT_APPLICABLE');
  }
  // recompute numbering: old side unchanged; each hunk's newStart shifts by the net change of the hunks above it
  let shift = 0;
  hunks = hunks.map((h) => {
    const r = renumber({ ...h, newStart: h.newStart + shift });
    shift += r.newLines - h.newLines;
    return r;
  });
  const updated: DiffFile = { ...target, hunks, additions: hunks.reduce((n, h) => n + h.lines.filter((l) => l.kind === 'add').length, 0), deletions: hunks.reduce((n, h) => n + h.lines.filter((l) => l.kind === 'del').length, 0) };
  const out = files.map((f, i) => (i === fi ? updated : f));
  return { files: out, path, hunksApplied: p.hunks.length };
}

/** True when the anchor (file, line, side) exists in the parsed revision. */
export function anchorExists(files: DiffFile[], path: string, line: number, side: 'old' | 'new'): boolean {
  const f = files.find((x) => (side === 'new' ? x.newPath === path : x.oldPath === path));
  if (!f) return false;
  return f.hunks.some((h) => h.lines.some((l) => (side === 'new' ? l.newLine === line : l.oldLine === line)));
}
