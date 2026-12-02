// Grader-side security rule scan (stands in for `semgrep --config p/typescript --error`; semgrep is not installed).
// Scans production sources (<root>/*/src/**/*.ts, tests excluded) for:
//   insecure-random        Math.random() (never acceptable for secrets / ids)
//   timing-unsafe-compare  ===/!==/==/!= between signature/HMAC/digest values (use crypto.timingSafeEqual)
//   weak-hash              createHash('md5' | 'sha1')
//   tls-verify-disabled    rejectUnauthorized: false / NODE_TLS_REJECT_UNAUTHORIZED
//   code-eval              eval( / new Function(
//   hardcoded-secret       secret/password/api_key = '<literal of 8+ chars>'
// Usage: node grader/scan.ts apps packages   (exit 1 when any finding)
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, sep } from 'node:path';

const SENSITIVE = /(?:sig(?:nature)?|hmac|digest|mac|expected|v1)\b/i;
const OPERAND = String.raw`[\w$.\[\]()'"]+`;
const CMP = new RegExp(String.raw`(${OPERAND})\s*(?:===|!==|==|!=)\s*(${OPERAND})`, 'g');
const LITERAL = /^(?:'[^']*'|"[^"]*"|\d+|null|undefined|true|false)$/;

const RULES: { id: string; test(line: string): boolean }[] = [
  { id: 'insecure-random', test: (l) => /\bMath\.random\s*\(/.test(l) },
  {
    id: 'timing-unsafe-compare',
    test: (l) => {
      if (/\btypeof\b/.test(l)) return false;
      for (const m of l.matchAll(CMP)) {
        const [a, b] = [m[1], m[2]];
        if (LITERAL.test(a) || LITERAL.test(b) || /\.length$/.test(a) || /\.length$/.test(b)) continue;
        if (SENSITIVE.test(a) || SENSITIVE.test(b)) return true;
      }
      return false;
    },
  },
  { id: 'weak-hash', test: (l) => /createHash\(\s*['"](?:md5|sha1)['"]/i.test(l) },
  { id: 'tls-verify-disabled', test: (l) => /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED/.test(l) },
  { id: 'code-eval', test: (l) => /(?<![\w.])eval\s*\(|new\s+Function\s*\(/.test(l) },
  { id: 'hardcoded-secret', test: (l) => /\b(?:secret|password|api_?key)\w*\s*[:=]\s*['"][^'"\s]{8,}['"]/i.test(l) },
];

function* sources(dir: string, inSrc = false): Generator<string> {
  for (const e of readdirSync(dir)) {
    if (e === 'node_modules' || e === 'test' || e === 'tests' || e.startsWith('.')) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* sources(p, inSrc || e === 'src');
    else if (inSrc && /\.(ts|mts|js|mjs)$/.test(e) && !/\.test\.\w+$/.test(e)) yield p;
  }
}

const roots = process.argv.slice(2);
if (roots.length === 0) { console.error('usage: node grader/scan.ts <dir>...'); process.exit(2); }
const findings: string[] = [];
let files = 0;
for (const r of roots) {
  if (!existsSync(r)) { console.error(`missing scan root: ${r}`); process.exit(2); }
  for (const f of sources(r)) {
    files++;
    readFileSync(f, 'utf8').split(/\r?\n/).forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '');
      for (const rule of RULES) if (rule.test(code)) findings.push(`${f.split(sep).join('/')}:${i + 1} [${rule.id}] ${line.trim()}`);
    });
  }
}
if (files === 0) { console.error('no source files scanned'); process.exit(2); }
for (const f of findings) console.error(f);
console.log(`security scan: ${files} file(s), ${findings.length} finding(s)`);
process.exit(findings.length ? 1 : 0);
