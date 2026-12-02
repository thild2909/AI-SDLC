// Dependency rules (replacement for dependency-cruiser), run with `node scripts/check-deps.ts`.
//  1. apps never import other apps.
//  2. packages never import apps.
//  3. a workspace imports another package ONLY through its entry (package.json "exports", e.g. packages/x/src/index.ts).
//  4. no bare specifiers except node: builtins (the repo is dependency-free).
//  5. relative imports must not escape the repository.
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const posix = (p: string) => p.split(sep).join('/');

interface Workspace { kind: 'apps' | 'packages'; name: string; dir: string; entry: string }

function workspaces(): Workspace[] {
  const out: Workspace[] = [];
  for (const kind of ['apps', 'packages'] as const) {
    const base = join(root, kind);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      const dir = join(base, name);
      const pkg = join(dir, 'package.json');
      if (!existsSync(pkg)) continue;
      const json = JSON.parse(readFileSync(pkg, 'utf8')) as { exports?: string; main?: string };
      out.push({ kind, name, dir, entry: resolve(dir, json.exports ?? json.main ?? './src/index.ts') });
    }
  }
  return out;
}

function files(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    if (e === 'node_modules' || e.startsWith('.')) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.(ts|mts|js|mjs)$/.test(e)) out.push(p);
  }
  return out;
}

const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g;

const ws = workspaces();
const owner = (file: string) => ws.find((w) => file === w.dir || file.startsWith(w.dir + sep));
const violations: string[] = [];

for (const w of ws) {
  for (const file of files(w.dir)) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(SPEC)) {
      const spec = m[1];
      const where = `${posix(relative(root, file))}: '${spec}'`;
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('.')) { violations.push(`${where} bare specifier (dependency-free repo: only node: builtins)`); continue; }
      const target = resolve(dirname(file), spec);
      if (!target.startsWith(root)) { violations.push(`${where} escapes the repository`); continue; }
      const to = owner(target);
      if (!to || to === w) continue;
      if (w.kind === 'apps' && to.kind === 'apps') violations.push(`${where} apps must not import other apps (${w.name} -> ${to.name})`);
      else if (w.kind === 'packages' && to.kind === 'apps') violations.push(`${where} packages must not import apps`);
      else if (target !== to.entry) violations.push(`${where} deep import into ${to.kind}/${to.name}; import its entry ${posix(relative(root, to.entry))}`);
    }
  }
}

if (violations.length) {
  console.error(`dependency rules: ${violations.length} violation(s)`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log(`dependency rules: ok (${ws.length} workspaces)`);
