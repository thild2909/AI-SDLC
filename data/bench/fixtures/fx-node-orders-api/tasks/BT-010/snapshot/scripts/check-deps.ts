// Dependency rules (a dependency-free stand-in for dependency-cruiser): `node scripts/check-deps.ts [dir=src]`.
// Rules live in .dependency-rules.json:
//   {"forbidden": [{"name": "...", "comment": "...", "from": "<regex on importing file>", "to": "<regex on dependency>"}]}
// Paths are repo-relative with forward slashes (src/routes/x.ts); relative imports are resolved, bare / node:
// specifiers are kept as written (node:sqlite). Exit 1 when any rule is violated.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Rule {
  name: string;
  comment?: string;
  from: string;
  to: string;
}

export interface Violation {
  rule: string;
  from: string;
  to: string;
}

const IMPORT_RE = /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\sfrom\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

export function importsOf(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(IMPORT_RE)) out.push(m[1] ?? m[2]);
  return out;
}

const toPosix = (p: string) => p.split(sep).join('/');

/** file (repo-relative) → its dependencies (resolved repo-relative paths, or bare specifiers). */
export function buildGraph(root: string, dir = 'src'): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  const walk = (abs: string) => {
    for (const f of readdirSync(abs)) {
      const p = join(abs, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|js|mjs)$/.test(f)) {
        const rel = toPosix(relative(root, p));
        graph.set(rel, importsOf(readFileSync(p, 'utf8')).map((s) =>
          s.startsWith('.') ? posix.normalize(posix.join(posix.dirname(rel), s)) : s));
      }
    }
  };
  walk(join(root, dir));
  return graph;
}

export function findViolations(rules: Rule[], graph: Map<string, string[]>): Violation[] {
  const out: Violation[] = [];
  for (const rule of rules) {
    const from = new RegExp(rule.from);
    const to = new RegExp(rule.to);
    for (const [file, deps] of graph) {
      if (!from.test(file)) continue;
      for (const d of deps) if (to.test(d)) out.push({ rule: rule.name, from: file, to: d });
    }
  }
  return out;
}

export function loadRules(root: string): Rule[] {
  return (JSON.parse(readFileSync(join(root, '.dependency-rules.json'), 'utf8')) as { forbidden: Rule[] }).forbidden;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const rules = loadRules(root);
  const graph = buildGraph(root, process.argv[2] ?? 'src');
  const violations = findViolations(rules, graph);
  for (const v of violations) console.log(`✖ ${v.rule}: ${v.from} → ${v.to}`);
  console.log(`check-deps: ${rules.length} rule(s), ${graph.size} module(s), ${violations.length} violation(s)`);
  process.exitCode = violations.length ? 1 : 0;
}
