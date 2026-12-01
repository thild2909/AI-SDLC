import { describe, expect, it } from 'vitest';
import { anchorExists, applySuggestedPatch, diffStats, parseUnifiedDiff, renderUnifiedDiff } from '../src/reviews/diff.js';
import { githubFileToDiff } from '../src/reviews/reviews.service.js';

const GIT = `BASE 0123abc
diff --git a/src/auth.ts b/src/auth.ts
index 1111111..2222222 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,5 +10,6 @@ export function login(user: string) {
   const a = 1;
-  const token = sign(user);
+  const token = sign(user, { expiresIn: '1h' });
+  console.log(token);
   return token;
 }

@@ -40,3 +41,3 @@ function other() {
   x();
-  y();
+  z();
 }
diff --git a/README.md b/README.md
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/README.md
@@ -0,0 +1,2 @@
+# Title
+no newline
\\ No newline at end of file
diff --git a/old.txt b/old.txt
deleted file mode 100644
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-gone
diff --git a/a.png b/a.png
Binary files a/a.png and b/a.png differ
diff --git a/src/x.ts b/src/y.ts
similarity index 90%
rename from src/x.ts
rename to src/y.ts
`;

describe('unified diff parser', () => {
  it('parses files, hunks and numbered lines (context / add / del), ignoring the preamble', () => {
    const files = parseUnifiedDiff(GIT);
    expect(files.map((f) => [f.oldPath, f.newPath, f.status, f.binary])).toEqual([
      ['src/auth.ts', 'src/auth.ts', 'modified', false], [null, 'README.md', 'added', false], ['old.txt', null, 'deleted', false],
      ['a.png', 'a.png', 'modified', true], ['src/x.ts', 'src/y.ts', 'renamed', false],
    ]);
    const h = files[0]!.hunks[0]!;
    expect(h).toMatchObject({ oldStart: 10, oldLines: 5, newStart: 10, newLines: 6, section: 'export function login(user: string) {' });
    expect(h.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ['context', 10, 10], ['del', 11, null], ['add', null, 11], ['add', null, 12], ['context', 12, 13], ['context', 13, 14], ['context', 14, 15],
    ]);
    expect(files[0]!.hunks[1]!.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([['context', 40, 41], ['del', 41, null], ['add', null, 42], ['context', 42, 43]]);
    expect(files[1]!.hunks[0]!.lines[1]).toMatchObject({ kind: 'add', text: 'no newline', newLine: 2, noNewline: true });
    expect(diffStats(files)).toEqual({ files: 5, additions: 5, deletions: 3 });
  });

  it('counts hunk lines, so a removed line starting with "--- " is a deletion, not a file header', () => {
    const d = `diff --git a/f.md b/f.md
--- a/f.md
+++ b/f.md
@@ -1,3 +1,2 @@
 keep
--- not a header
+++ not a header either
-x
`;
    const [f] = parseUnifiedDiff(d.replace('@@ -1,3 +1,2 @@', '@@ -1,3 +1,2 @@'));
    expect(f!.hunks[0]!.lines.map((l) => [l.kind, l.text])).toEqual([['context', 'keep'], ['del', '-- not a header'], ['add', '++ not a header either'], ['del', 'x']]);
  });

  it('round-trips through renderUnifiedDiff (stable canonical form)', () => {
    const once = renderUnifiedDiff(parseUnifiedDiff(GIT));
    expect(renderUnifiedDiff(parseUnifiedDiff(once))).toBe(once);
    expect(once).toContain('\\ No newline at end of file');
    expect(once).toContain('rename from src/x.ts');
  });

  it('parses plain (non-git) unified diffs and CRLF input', () => {
    const files = parseUnifiedDiff('--- a/x.py\t2024-01-01\r\n+++ b/x.py\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n--- a/y.py\n+++ b/y.py\n@@ -1 +1,2 @@\n x\n+y\n');
    expect(files.map((f) => f.newPath)).toEqual(['x.py', 'y.py']);
    expect(files[0]!.hunks[0]!.lines.map((l) => l.text)).toEqual(['a', 'b']);
  });

  it('rejects malformed / truncated hunks (never silently drops lines)', () => {
    expect(() => parseUnifiedDiff('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n x\n')).toThrow(/truncated hunk/);
    expect(() => parseUnifiedDiff('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n x\n?junk\n')).toThrow(/malformed hunk/);
  });

  it('anchors: a thread may only target a line present on the given side', () => {
    const files = parseUnifiedDiff(GIT);
    expect(anchorExists(files, 'src/auth.ts', 12, 'new')).toBe(true);
    expect(anchorExists(files, 'src/auth.ts', 11, 'old')).toBe(true);
    expect(anchorExists(files, 'src/auth.ts', 99, 'new')).toBe(false);
    expect(anchorExists(files, 'old.txt', 1, 'new')).toBe(false);
  });
});

describe('applying a suggested patch (new revision)', () => {
  const base = `diff --git a/src/auth.ts b/src/auth.ts
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,3 +10,4 @@
 const a = 1;
-const token = sign(user);
+const token = sign(user, opts);
+console.log(token);
 return token;
@@ -40,2 +41,2 @@
 x();
-y();
+z();
`;
  it('drops a withdrawn addition, keeps old-side lines, renumbers later hunks', () => {
    const patch = `--- a/src/auth.ts
+++ b/src/auth.ts
@@ -11,3 +11,2 @@
 const token = sign(user, opts);
-console.log(token);
 return token;
`;
    const r = applySuggestedPatch(parseUnifiedDiff(base), patch);
    const f = r.files[0]!;
    expect(f.hunks[0]!.lines.map((l) => [l.kind, l.text])).toEqual([['context', 'const a = 1;'], ['del', 'const token = sign(user);'], ['add', 'const token = sign(user, opts);'], ['context', 'return token;']]);
    expect(f.hunks[0]).toMatchObject({ oldLines: 3, newLines: 3 });
    expect(f.hunks[1]).toMatchObject({ newStart: 40 }); // shifted up by one
    expect(f.additions).toBe(2);
    // the result re-parses (valid diff)
    expect(parseUnifiedDiff(renderUnifiedDiff(r.files))[0]!.hunks[1]!.lines.map((l) => l.newLine)).toEqual([40, null, 41]);
  });

  it('turns a removed unchanged (context) line into a deletion and inserts additions', () => {
    const patch = `--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,1 +10,2 @@
-const a = 1;
+const a = 2;
+const b = 3;
`;
    const f = applySuggestedPatch(parseUnifiedDiff(base), patch).files[0]!;
    expect(f.hunks[0]!.lines.slice(0, 3).map((l) => [l.kind, l.text, l.oldLine, l.newLine])).toEqual([['del', 'const a = 1;', 10, null], ['add', 'const a = 2;', null, 10], ['add', 'const b = 3;', null, 11]]);
    expect(f.hunks[1]!.newStart).toBe(42);
  });

  it('refuses patches that do not apply to the reviewed lines, touch other files or several files', () => {
    const notThere = `--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,1 +1,1 @@\n-nope\n+yes\n`;
    expect(() => applySuggestedPatch(parseUnifiedDiff(base), notThere)).toThrow(/does not apply/);
    expect(() => applySuggestedPatch(parseUnifiedDiff(base), `--- a/other.ts\n+++ b/other.ts\n@@ -1 +1 @@\n-a\n+b\n`)).toThrow(/not a file on the new side/);
    expect(() => applySuggestedPatch(parseUnifiedDiff(base), `${notThere}--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-a\n+b\n`)).toThrow(/exactly one file/);
  });
});

describe('GitHub pulls/files → git diff', () => {
  it('reassembles per-file patches (added, renamed, binary without patch)', () => {
    const lim: string[] = [];
    const text = [
      githubFileToDiff({ filename: 'src/new.ts', status: 'added', patch: '@@ -0,0 +1,2 @@\n+a\n+b' }, lim),
      githubFileToDiff({ filename: 'src/b.ts', previous_filename: 'src/a.ts', status: 'renamed', patch: '@@ -1 +1 @@\n-x\n+y' }, lim),
      githubFileToDiff({ filename: 'logo.png', status: 'modified', changes: 10 }, lim),
    ].join('');
    const files = parseUnifiedDiff(text);
    expect(files.map((f) => [f.oldPath, f.newPath, f.status, f.binary])).toEqual([[null, 'src/new.ts', 'added', false], ['src/a.ts', 'src/b.ts', 'renamed', false], ['logo.png', 'logo.png', 'modified', true]]);
    expect(lim).toEqual(['logo.png: no patch from GitHub (binary or too large)']);
  });
});
