import { describe, expect, it } from 'vitest';
import { ancestorsOf, childrenOf, codeLines, mergeFull, codeProjects, commentStyle, fileDownload, matchesQuery, sortProjects, tokenize } from '../lib/code-browser';

const cs = (projectId: string, updatedAt: string, o: Partial<{ status: string; needsMyReview: boolean }> = {}) => ({
  projectId, updatedAt, status: o.status ?? 'open', needsMyReview: o.needsMyReview ?? false, stats: { files: 2, additions: 10, deletions: 3 },
});

describe('codeProjects', () => {
  it('groups change sets per project with counts, newest first', () => {
    const ps = codeProjects([cs('p1', '2026-01-01T00:00:00Z'), cs('p2', '2026-03-01T00:00:00Z', { needsMyReview: true }), cs('p1', '2026-02-01T00:00:00Z', { status: 'merged' })], new Map([['p1', 'Alpha']]));
    expect(ps.map((p) => p.projectId)).toEqual(['p2', 'p1']);
    const a = ps.find((p) => p.projectId === 'p1')!;
    expect(a).toMatchObject({ name: 'Alpha', changeSets: 2, active: 1, waitingForMe: 0, additions: 20, deletions: 6, files: 4, lastUpdated: '2026-02-01T00:00:00Z' });
    expect(ps[0]!.name).toBe('p2');
    expect(ps[0]!.waitingForMe).toBe(1);
  });
  it('puts pinned projects first and can sort by name', () => {
    const ps = [{ projectId: 'a', name: 'Zed', lastUpdated: '2' }, { projectId: 'b', name: 'Abe', lastUpdated: '3' }, { projectId: 'c', name: 'Moe', lastUpdated: '1' }];
    expect(sortProjects(ps, 'recent', new Set()).map((p) => p.projectId)).toEqual(['b', 'a', 'c']);
    expect(sortProjects(ps, 'name', new Set(['c'])).map((p) => p.projectId)).toEqual(['c', 'b', 'a']);
  });
  it('matches queries case-insensitively', () => {
    expect(matchesQuery('SL-Operations', 'oper')).toBe(true);
    expect(matchesQuery('test', '  ')).toBe(true);
    expect(matchesQuery('test', 'x')).toBe(false);
  });
});

describe('childrenOf', () => {
  const changed = ['src/routes/index.tsx', 'src/router.tsx', 'package.json', 'src/components/ui/button.tsx', 'new/x.ts'];
  it('derives folders and files from the changed paths, folders first', () => {
    expect(childrenOf('', changed).map((n) => `${n.kind}:${n.name}`)).toEqual(['dir:new', 'dir:src', 'file:package.json']);
    expect(childrenOf('src', changed).map((n) => `${n.kind}:${n.path}`)).toEqual(['dir:src/components', 'dir:src/routes', 'file:src/router.tsx']);
  });
  it('merges the repository listing of the folder without duplicates', () => {
    const listing = [{ type: 'dir' as const, path: 'src' }, { type: 'dir' as const, path: 'public' }, { type: 'file' as const, path: 'README.md' }, { type: 'file' as const, path: 'package.json' }];
    expect(childrenOf('', changed, listing).map((n) => n.name)).toEqual(['new', 'public', 'src', 'package.json', 'README.md']);
  });
  it('lists the ancestors of a file', () => {
    expect(ancestorsOf('a/b/c.ts')).toEqual(['a', 'a/b']);
    expect(ancestorsOf('c.ts')).toEqual([]);
  });
});

const line = (kind: 'context' | 'add' | 'del', text: string, oldLine: number | null, newLine: number | null) => ({ kind, text, oldLine, newLine });

describe('codeLines / fileDownload / mergeFull', () => {
  it('marks added lines and inserts removed lines into the whole file', () => {
    const f = { status: 'modified', newPath: 'b.ts', oldPath: 'b.ts', hunks: [{ oldStart: 2, oldLines: 2, newStart: 2, newLines: 3, lines: [line('context', 'two', 2, 2), line('del', 'three', 3, null), line('add', 'THREE', null, 3), line('add', 'extra', null, 4)] }] };
    expect(mergeFull('one\ntwo\nTHREE\nextra\nfive\n', f).map((l) => (l.kind === 'gap' ? 'gap' : `${l.kind}:${l.num}:${l.text}`))).toEqual([
      'context:1:one', 'context:2:two', 'del:3:three', 'add:3:THREE', 'add:4:extra', 'context:5:five',
    ]);
    const tail = { status: 'modified', newPath: 'c', oldPath: 'c', hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 1, lines: [line('context', 'a', 1, 1), line('del', 'b', 2, null)] }] };
    expect(mergeFull('a\n', tail).map((l) => (l.kind === 'gap' ? 'gap' : `${l.kind}:${l.text}`))).toEqual(['context:a', 'del:b']);
    expect(mergeFull('p\nq\n', { status: 'deleted', newPath: null, oldPath: 'd', hunks: [] }).every((l) => l.kind === 'del')).toBe(true);
  });
  it('shows a new file as plain numbered content and downloads it whole', () => {
    const f = { status: 'added', newPath: 'src/a.ts', oldPath: null, hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: [line('add', 'const a = 1;', null, 1), line('add', 'export { a };', null, 2)] }] };
    expect(codeLines(f)).toEqual([{ kind: 'context', num: 1, text: 'const a = 1;' }, { kind: 'context', num: 2, text: 'export { a };' }]);
    expect(fileDownload(f)).toEqual({ name: 'a.ts', text: 'const a = 1;\nexport { a };\n', patch: false });
  });
  it('shows changed regions with gaps and downloads a patch for a modified file', () => {
    const f = { status: 'modified', newPath: 'b.ts', oldPath: 'b.ts', hunks: [{ oldStart: 5, oldLines: 2, newStart: 5, newLines: 2, section: 'fn', lines: [line('context', 'x', 5, 5), line('del', 'y', 6, null), line('add', 'z', null, 6)] }] };
    expect(codeLines(f)).toEqual([{ kind: 'gap', text: 'Lines 1–4 unchanged' }, { kind: 'context', num: 5, text: 'x' }, { kind: 'del', num: 6, text: 'y' }, { kind: 'add', num: 6, text: 'z' }]);
    const d = fileDownload(f);
    expect(d.name).toBe('b.ts.patch');
    expect(d.text).toBe('--- a/b.ts\n+++ b/b.ts\n@@ -5,2 +5,2 @@ fn\n x\n-y\n+z\n');
  });
});

describe('tokenize', () => {
  it('classifies keywords, strings, numbers, types and line comments', () => {
    const { tokens } = tokenize('import { Button } from "@/ui"; // hi', 'c');
    expect(tokens.find((t) => t.text === 'import')!.kind).toBe('keyword');
    expect(tokens.find((t) => t.text === 'Button')!.kind).toBe('type');
    expect(tokens.find((t) => t.text === '"@/ui"')!.kind).toBe('string');
    expect(tokens[tokens.length - 1]).toEqual({ kind: 'comment', text: '// hi' });
    expect(tokens.map((t) => t.text).join('')).toBe('import { Button } from "@/ui"; // hi');
  });
  it('carries block comments across lines', () => {
    const a = tokenize('x /* start', 'c');
    expect(a.inBlock).toBe(true);
    const b = tokenize('still */ y = 2', 'c', true);
    expect(b.inBlock).toBe(false);
    expect(b.tokens[0]).toEqual({ kind: 'comment', text: 'still */' });
    expect(b.tokens.find((t) => t.text === '2')!.kind).toBe('number');
  });
  it('picks the comment style from the path', () => {
    expect(commentStyle('a/b.py')).toBe('hash');
    expect(commentStyle('Dockerfile')).toBe('hash');
    expect(commentStyle('m.sql')).toBe('sql');
    expect(commentStyle('x.json')).toBe('none');
    expect(commentStyle('x.go')).toBe('c');
    expect(tokenize('"#not" # yes', 'hash').tokens.pop()).toEqual({ kind: 'comment', text: '# yes' });
  });
});

describe('live preview helpers', async () => {
  const { previewStepIndex, previewIsActive, previewOrigin, browserView } = await import('../lib/code-browser');
  it('maps runner statuses to steps and views', () => {
    expect(previewStepIndex('preparing')).toBe(0);
    expect(previewStepIndex('building')).toBe(2);
    expect(previewStepIndex('ready')).toBe(4);
    expect(previewIsActive('starting')).toBe(true);
    expect(previewIsActive('failed')).toBe(false);
    expect(previewIsActive(undefined)).toBe(false);
    expect(previewOrigin('https://abc123defg.preview.example.dev/?__msn_access=x.y')).toBe('https://abc123defg.preview.example.dev');
    expect(previewOrigin('nope')).toBe('');
    expect(browserView('preview')).toBe('preview');
    expect(browserView('x')).toBe('code');
  });
});
