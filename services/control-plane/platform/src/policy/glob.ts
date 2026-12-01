/** Glob + path normalisation for path-based policies (protected paths, sensitive files, capabilities). */
const cache = new Map<string, RegExp>();

/**
 * Glob → RegExp (`**`, `*`, `?`, `{a,b}`). A pattern without `/` matches the basename at any depth. Case-insensitive:
 * on case-insensitive filesystems `TSConfig.json` IS `tsconfig.json`, so a case-sensitive guard would be bypassable.
 */
export function globToRegExp(glob: string): RegExp {
  const hit = cache.get(glob);
  if (hit) return hit;
  let g = glob.replace(/\\/g, '/');
  const anchored = g.includes('/');
  if (g.startsWith('/')) g = g.slice(1);
  let re = ''; let brace = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*') {
      if (g[i + 1] === '*') { const slash = g[i + 2] === '/'; re += slash ? '(?:.*/)?' : '.*'; i += slash ? 2 : 1; } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { brace++; re += '(?:'; }
    else if (c === '}' && brace > 0) { brace--; re += ')'; }
    else if (c === ',' && brace > 0) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  const out = new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}$`, 'i');
  cache.set(glob, out);
  return out;
}

/** Workspace-relative forward-slash form; null when the path escapes the root via `..` (maximally suspicious). */
export function normalizePath(p: string): string | null {
  const s = p.trim().replace(/\\/g, '/').replace(/^[A-Za-z]:\//, '').replace(/^\/+/, '');
  const out: string[] = [];
  for (const seg of s.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (!out.length) return null; out.pop(); continue; }
    out.push(seg);
  }
  return out.join('/');
}

export function matchesAny(path: string, globs: readonly string[]): string | undefined {
  const n = normalizePath(path);
  if (n === null) return '<path-escapes-root>';
  return globs.find((g) => { const re = globToRegExp(g); return re.test(n) || re.test(`${n}/`); });
}

/** Capability glob: `code.*` matches `code.search`; `*` matches anything. */
export function capabilityMatches(capability: string, pattern: string): boolean {
  if (pattern === '*') return true;
  return new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^$()|[\]\\{}]/g, '\\$&')).join('.*')}$`).test(capability);
}

/** basename, lower-cased, Windows executable suffix stripped (defence in depth on top of the guard's argv normalisation). */
export function commandName(word: string): string {
  const base = word.replace(/\\/g, '/').split('/').pop() ?? word;
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '');
}
