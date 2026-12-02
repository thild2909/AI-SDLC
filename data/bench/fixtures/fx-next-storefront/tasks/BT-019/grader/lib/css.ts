/**
 * Minimal CSS reader for graders (no dependencies): top-level rules and @media blocks with min-width / max-width
 * conditions, `var(--token)` resolution from :root, and a simplified cascade (exact selector match, source order wins;
 * specificity is NOT modelled). It inspects declared CSS, it does not lay out or paint anything.
 */
export interface Rule {
  media: string | null;
  selectors: string[];
  decls: Record<string, string>;
}

export function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseDecls(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of body.split(';')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    const k = part.slice(0, i).trim().toLowerCase();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

const normSel = (s: string) => s.trim().replace(/\s+/g, ' ');

export function parseCss(src: string): Rule[] {
  const css = stripComments(src);
  const rules: Rule[] = [];
  let i = 0;
  const readBlock = (start: number): [string, number] => {
    let depth = 1;
    let j = start;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    return [css.slice(start, j - 1), j];
  };
  const parseRules = (block: string, media: string | null) => {
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(block))) {
      rules.push({ media, selectors: m[1].split(',').map(normSel).filter(Boolean), decls: parseDecls(m[2]) });
    }
  };
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    const prelude = css.slice(i, open).trim();
    const [body, next] = readBlock(open + 1);
    if (prelude.startsWith('@media')) parseRules(body, prelude.slice(6).trim());
    else if (!prelude.startsWith('@')) {
      rules.push({ media: null, selectors: prelude.split(',').map(normSel).filter(Boolean), decls: parseDecls(body) });
    }
    i = next;
  }
  return rules;
}

/** Evaluate `(min-width: Npx)` / `(max-width: Npx)` conditions joined with `and` (commas = or). */
export function mediaMatches(media: string | null, width: number): boolean {
  if (!media) return true;
  return media.split(',').some((q) => {
    const conds = [...q.matchAll(/\(\s*(min|max)-width\s*:\s*([\d.]+)(px|em|rem)\s*\)/g)];
    if (conds.length === 0) return /^(all|screen)?\s*$/.test(q.trim());
    return conds.every(([, kind, n, unit]) => {
      const px = Number(n) * (unit === 'px' ? 1 : 16);
      return kind === 'min' ? width >= px : width <= px;
    });
  });
}

export function rootTokens(rules: Rule[]): Record<string, string> {
  const t: Record<string, string> = {};
  for (const r of rules) if (!r.media && r.selectors.includes(':root')) for (const [k, v] of Object.entries(r.decls)) if (k.startsWith('--')) t[k] = v;
  return t;
}

export function resolveVars(value: string, tokens: Record<string, string>, depth = 0): string {
  if (depth > 10) return value;
  const out = value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)/g, (_, name: string, fb?: string) => tokens[name] ?? fb ?? '');
  return out.includes('var(') ? resolveVars(out, tokens, depth + 1) : out;
}

/** Declarations that apply to exactly `selector` at viewport `width` (source order, later wins), vars resolved. */
export function computed(rules: Rule[], selector: string, width: number): Record<string, string> {
  const tokens = rootTokens(rules);
  const out: Record<string, string> = {};
  const sel = normSel(selector);
  for (const r of rules) {
    if (!r.selectors.includes(sel) || !mediaMatches(r.media, width)) continue;
    for (const [k, v] of Object.entries(r.decls)) out[k] = resolveVars(v, tokens).replace(/\s*!important\s*$/, '').trim();
  }
  return out;
}

/** "16px" → 16, "1.5rem" → 24, "0" → 0, else NaN. */
export function toPx(v: string | undefined): number {
  if (v === undefined) return NaN;
  const m = v.trim().match(/^(-?[\d.]+)(px|rem|em)?$/);
  if (!m) return NaN;
  return Number(m[1]) * (m[2] === 'rem' || m[2] === 'em' ? 16 : 1);
}

// ------------------------------------------------------------------------------------------------ colour
export function parseColor(v: string | undefined): [number, number, number] | null {
  if (!v) return null;
  const s = v.trim().toLowerCase();
  const named: Record<string, string> = { white: '#ffffff', black: '#000000', red: '#ff0000', transparent: '' };
  const c = named[s] ?? s;
  let m = c.match(/#([0-9a-f]{6}|[0-9a-f]{3})\b/);
  if (m) {
    const h = m[1].length === 3 ? m[1].split('').map((x) => x + x).join('') : m[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
  }
  m = c.match(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return null;
}

function lum([r, g, b]: [number, number, number]): number {
  const f = (x: number) => {
    const v = x / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrast(a: [number, number, number], b: [number, number, number]): number {
  const x = lum(a);
  const y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Colour of a `background` / `background-color` declaration (first colour token found). */
export function backgroundOf(decls: Record<string, string>): [number, number, number] | null {
  return parseColor(decls['background-color']) ?? (decls.background ? parseColor(decls.background.match(/#[0-9a-f]{3,6}\b|rgba?\([^)]*\)|\bwhite\b|\bblack\b/i)?.[0]) : null);
}
