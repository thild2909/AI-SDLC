// Minimal, dependency-free runner for the `pattern-regex` subset of Semgrep rules (Semgrep itself is not installed).
// Rule files are Semgrep configs written as JSON (YAML ⊃ JSON, so they also load in real Semgrep):
//   {"rules": [{"id": "...", "message": "...", "severity": "ERROR", "languages": ["generic"],
//               "pattern-regex": "<regex>", "paths": {"include": ["src/**/*.ts"], "exclude": ["**/*.test.ts"]}}]}
// The regex runs over the whole file (JavaScript RegExp, flags g+m; a leading (?i) / (?s) becomes the i / s flag).
// Usage: node scripts/semgrep-lite.ts --config <file.json | dir> <target...>
// Exit: 0 no findings, 1 findings, 2 bad usage / config.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

interface Rule {
  id: string;
  message: string;
  severity?: string;
  'pattern-regex': string;
  paths?: { include?: string[]; exclude?: string[] };
}

function fail(msg: string): never {
  console.error(`semgrep-lite: ${msg}`);
  process.exit(2);
}

function globToRe(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`(^|/)${re}$`);
}

function loadRules(config: string): Rule[] {
  const files = statSync(config).isDirectory()
    ? readdirSync(config).filter((f) => f.endsWith('.json')).map((f) => join(config, f))
    : [config];
  const rules: Rule[] = [];
  for (const f of files) {
    let doc: { rules?: Rule[] };
    try { doc = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { fail(`${f}: ${(e as Error).message}`); }
    if (!Array.isArray(doc.rules) || doc.rules.length === 0) fail(`${f}: no "rules"`);
    for (const r of doc.rules) {
      if (!r.id || typeof r['pattern-regex'] !== 'string') fail(`${f}: every rule needs "id" and "pattern-regex"`);
      rules.push(r);
    }
  }
  return rules;
}

function compile(src: string): RegExp {
  let flags = 'gm';
  let body = src;
  for (;;) {
    const m = body.match(/^\(\?([is]+)\)/);
    if (!m) break;
    flags += m[1];
    body = body.slice(m[0].length);
  }
  try { return new RegExp(body, [...new Set(flags)].join('')); } catch (e) { fail(`bad pattern-regex ${src}: ${(e as Error).message}`); }
}

function walk(p: string, out: string[]): void {
  if (statSync(p).isDirectory()) {
    for (const f of readdirSync(p)) if (f !== 'node_modules' && !f.startsWith('.')) walk(join(p, f), out);
  } else if (/\.(ts|js|mjs|cjs)$/.test(p)) out.push(p);
}

const args = process.argv.slice(2);
const ci = args.indexOf('--config');
if (ci < 0 || !args[ci + 1]) fail('usage: --config <file|dir> <target...>');
const rules = loadRules(args[ci + 1]);
const targets = args.filter((_, i) => i !== ci && i !== ci + 1);
if (targets.length === 0) fail('no target');
const files: string[] = [];
for (const t of targets) walk(t, files);

let findings = 0;
for (const file of files) {
  const rel = relative(process.cwd(), file).split(sep).join('/');
  const text = readFileSync(file, 'utf8');
  for (const r of rules) {
    if (r.paths?.include && !r.paths.include.some((g) => globToRe(g).test(rel))) continue;
    if (r.paths?.exclude?.some((g) => globToRe(g).test(rel))) continue;
    for (const m of text.matchAll(compile(r['pattern-regex']))) {
      const line = text.slice(0, m.index).split('\n').length;
      console.log(`${rel}:${line}: [${r.severity ?? 'ERROR'}] ${r.id}: ${r.message}`);
      findings++;
    }
  }
}
console.log(`semgrep-lite: ${rules.length} rule(s), ${files.length} file(s), ${findings} finding(s)`);
process.exit(findings > 0 ? 1 : 0);
