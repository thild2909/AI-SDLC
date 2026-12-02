import { describe, expect, it } from 'vitest';
import { applyHunks, fileText, matchesNewSide, refCandidates, repoOfChangeSet, safeRepoPath, toEntries, wholeSide } from '../src/reviews/code.js';
import { parseUnifiedDiff } from '../src/reviews/diff.js';

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts',
  '@@ -2,3 +2,3 @@', ' two', '-three', '+THREE', ' four',
  '@@ -7,2 +7,3 @@', ' seven', ' eight', '+eight-and-a-half',
  'diff --git a/n.ts b/n.ts', 'new file mode 100644', '--- /dev/null', '+++ b/n.ts', '@@ -0,0 +1,2 @@', '+x', '+y',
  'diff --git a/d.ts b/d.ts', 'deleted file mode 100644', '--- a/d.ts', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-p', '-q', '',
].join('\n');
const OLD = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'].join('\n') + '\n';
const NEW = ['one', 'two', 'THREE', 'four', 'five', 'six', 'seven', 'eight', 'eight-and-a-half', 'nine'].join('\n') + '\n';

describe('code browser helpers', () => {
  const files = parseUnifiedDiff(DIFF);
  const a = files[0]!;

  it('applies hunks to the base to rebuild the head', () => {
    expect(applyHunks(OLD, a.hunks)).toBe(NEW);
    expect(applyHunks(OLD.replace('two', 'TWO'), a.hunks)).toBeNull(); // base moved on
    expect(applyHunks(OLD.replace(/\n/g, '\r\n'), a.hunks)).not.toBeNull(); // CRLF tolerated
  });
  it('checks that a head file matches the new side of the diff', () => {
    expect(matchesNewSide(NEW, a.hunks)).toBe(true);
    expect(matchesNewSide(OLD, a.hunks)).toBe(false);
  });
  it('takes whole added / deleted files from the diff', () => {
    expect(wholeSide(files[1]!, 'new')).toBe('x\ny\n');
    expect(wholeSide(files[2]!, 'old')).toBe('p\nq\n');
  });
  it('finds the repository of a change set', () => {
    expect(repoOfChangeSet({ source: 'github_pr', sourceRef: 'acme/app#12' }, [])).toEqual({ repo: 'acme/app', defaultBranch: null });
    expect(repoOfChangeSet({ source: 'harness', sourceRef: 'wi:1' }, [{ provider: 'local', externalRef: '/x', defaultBranch: 'main' }, { provider: 'github', externalRef: 'https://github.com/acme/web.git', defaultBranch: 'dev' }]))
      .toEqual({ repo: 'acme/web', defaultBranch: 'dev' });
    expect(repoOfChangeSet({ source: 'manual', sourceRef: 'paste' }, [{ provider: 'gitlab', externalRef: 'g/x', defaultBranch: 'main' }])).toBeNull();
  });
  it('orders refs without blanks or duplicates', () => {
    expect(refCandidates('abc', null, 'abc', ' main ', undefined)).toEqual(['abc', 'main']);
  });
  it('refuses unsafe paths', () => {
    expect(safeRepoPath('/src/a.ts/')).toBe('src/a.ts');
    expect(safeRepoPath('')).toBe('');
    for (const p of ['../etc/passwd', 'a/../../b', 'a\\b', 'a\0b', './a']) expect(() => safeRepoPath(p), p).toThrow();
  });
  it('maps listings and file text', () => {
    expect(toEntries([{ type: 'file', path: 'b.ts', size: 3 }, { type: 'dir', path: 'src' }, { type: 'symlink', path: 'l' }, { type: 'file', path: 'a.ts' }]))
      .toEqual([{ type: 'dir', path: 'src', size: null }, { type: 'file', path: 'a.ts', size: null }, { type: 'file', path: 'b.ts', size: 3 }]);
    expect(fileText('a\0b')).toEqual({ content: '', binary: true, truncated: false });
    expect(fileText('x'.repeat(1_000_001)).truncated).toBe(true);
  });
});

describe('ReviewService.codeTree / codeFile (fake store + fake gateway)', async () => {
  const { ReviewService } = await import('../src/reviews/reviews.service.js');
  const { FakeCodeReviewAgent } = await import('../src/reviews/clients.js');
  const H = 'h'.repeat(40); const B = 'b'.repeat(40);
  const files = parseUnifiedDiff(DIFF).map((f, i) => ({ ...f, fileIndex: i }));
  const cs = { changeSetId: 'cs1', tenantId: 't', projectId: 'p', source: 'harness', sourceRef: 'wi:1', currentRevision: 1, headCommit: H, baseCommit: B };
  const store = {
    runInTx: (_t: string, fn: (ctx: unknown) => unknown) => fn({ tenantId: 't' }),
    getChangeSet: async (_c: unknown, id: string) => (id === 'cs1' ? cs : null),
    getRevision: async () => ({ revision: 1, headCommit: H, baseCommit: B }),
    listFiles: async () => files,
  };
  const calls: Record<string, unknown>[] = [];
  const prs = {
    async invoke(_s: unknown, cap: string, args: Record<string, unknown>) {
      calls.push({ cap, ...args });
      if (cap !== 'repo.read') return { ok: false, items: [] };
      if (args.path === '' && args.ref === H) return { ok: true, items: [{ type: 'file', path: 'README.md' }, { type: 'dir', path: 'src' }] };
      if (args.path === 'src/a.ts' && args.ref === B) return { ok: true, items: [{ type: 'file', path: 'src/a.ts', content: OLD }] };
      if (args.path === 'README.md' && args.ref === 'dev') return { ok: true, items: [{ type: 'file', path: 'README.md', content: '# hi\n' }] };
      if (args.path === 'secret') return { ok: false, items: [], errorCode: 'PERMISSION_DENIED', errorMessage: 'repo not granted' };
      return { ok: false, items: [], errorCode: 'NOT_FOUND', errorMessage: 'Not Found' };
    },
  };
  const repositories = async () => [{ provider: 'github', externalRef: 'git@github.com:acme/web.git', defaultBranch: 'dev' }];
  const svc = new ReviewService({ store: store as never, evidence: {} as never, workflows: {} as never, workItems: {} as never, agent: new FakeCodeReviewAgent(), prs, repositories });
  const ann = { id: 'ann', kind: 'human' as const, roles: ['viewer'] };

  it('lists the repository at the head commit', async () => {
    expect(await svc.codeTree('t', ann, { id: 'cs1' })).toEqual({ available: true, repo: 'acme/web', ref: H, path: '', entries: [{ type: 'dir', path: 'src', size: null }, { type: 'file', path: 'README.md', size: null }] });
  });
  it('rebuilds a modified file from the base when the head is not on GitHub', async () => {
    expect(await svc.codeFile('t', ann, { id: 'cs1', path: 'src/a.ts' })).toMatchObject({ available: true, origin: 'reconstructed', ref: B, content: NEW });
  });
  it('reads an unchanged file at the first ref that has it (head → base → default branch)', async () => {
    expect(await svc.codeFile('t', ann, { id: 'cs1', path: 'README.md' })).toMatchObject({ available: true, origin: 'repo', ref: 'dev', content: '# hi\n' });
  });
  it('serves added / deleted files from the diff without the gateway', async () => {
    const before = calls.length;
    expect(await svc.codeFile('t', ann, { id: 'cs1', path: 'n.ts' })).toMatchObject({ origin: 'diff', content: 'x\ny\n' });
    expect(await svc.codeFile('t', ann, { id: 'cs1', path: 'd.ts' })).toMatchObject({ origin: 'diff', content: 'p\nq\n' });
    expect(calls.length).toBe(before);
  });
  it('stops on a gateway refusal and says why; refuses unsafe paths', async () => {
    expect(await svc.codeFile('t', ann, { id: 'cs1', path: 'secret' })).toEqual({ available: false, path: 'secret', reason: 'repo.read failed: repo not granted' });
    await expect(svc.codeFile('t', ann, { id: 'cs1', path: '../x' })).rejects.toMatchObject({ code: 'BAD_INPUT' });
    await expect(svc.codeTree('t', ann, { id: 'nope' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('reports a project without a GitHub repository', async () => {
    const bare = new ReviewService({ store: store as never, evidence: {} as never, workflows: {} as never, workItems: {} as never, agent: new FakeCodeReviewAgent(), prs });
    expect(await bare.codeTree('t', ann, { id: 'cs1' })).toEqual({ available: false, reason: 'no GitHub repository is connected to this project' });
    expect(await bare.codeFile('t', ann, { id: 'cs1', path: 'n.ts' })).toMatchObject({ available: true, origin: 'diff' });
  });
});
