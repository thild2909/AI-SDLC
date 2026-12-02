/**
 * Renderers of SDLC deliverables (pure): markdown tables / documents, mermaid diagrams and self-contained HTML pages.
 * Every piece of agent-authored text is escaped for its target: markdown table cells (pipes / newlines), mermaid labels
 * (quotes, brackets, angle brackets), HTML (all of & < > " '). HTML pages load no external resource and run no script:
 * the console shows them in `<iframe sandbox srcdoc>` without allow-scripts, so navigation uses anchors + CSS :target.
 */

// ------------------------------------------------------------------ value helpers
export const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
export const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).map((s) => s.trim()).filter(Boolean) : []);
export const objs = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)) : []);
export const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

// ------------------------------------------------------------------ HTML
export function escapeHtml(s: unknown): string {
  return str(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
/** Safe fragment id / anchor (letters, digits, `-`, `_`). */
export function slug(s: unknown, fallback = 'x'): string {
  const v = str(s).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return v || fallback;
}

const BASE_CSS = `*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1f2328;background:#f6f7f9}
h1{font-size:18px;margin:0 0 4px}h2{font-size:15px;margin:0 0 4px}h3{font-size:13px;margin:12px 0 4px;color:#57606a;text-transform:uppercase;letter-spacing:.04em}
p{margin:4px 0}.muted{color:#57606a}.wrap{padding:16px;max-width:1100px;margin:0 auto}
.chip{display:inline-block;padding:1px 8px;border-radius:10px;background:#eaeef2;font-size:12px;margin:2px 4px 2px 0}
.ac{background:#ddf4ff;color:#0a3069}`;

/** Wraps a body into a complete, script-free, self-contained HTML document. */
export function htmlPage(title: string, body: string, css = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${BASE_CSS}${css}</style></head><body>${body}</body></html>`;
}

// ------------------------------------------------------------------ markdown
/** One markdown table cell: no pipes, no line breaks, bounded. */
export function mdCell(v: unknown, max = 600): string {
  const s = str(v).replace(/\r?\n+/g, ' ').replace(/\|/g, '\\|').trim();
  return (s.length > max ? `${s.slice(0, max - 1)}…` : s) || '-';
}
export function mdTable(headers: string[], rows: unknown[][]): string {
  if (!rows.length) return '_None._';
  return [`| ${headers.map((h) => mdCell(h)).join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${headers.map((_h, i) => mdCell(r[i])).join(' | ')} |`)].join('\n');
}
/** Free text inside a markdown document: one paragraph, headings / html neutralised. */
export function mdText(v: unknown): string {
  // no HTML entities: the console renders markdown as text, and every HTML / docx export escapes it itself
  return str(v).replace(/\r/g, '').replace(/^#+\s/gm, '').trim();
}
export const mdList = (items: unknown[]): string => (items.length ? items.map((i) => `- ${mdText(i).replace(/\n+/g, ' ')}`).join('\n') : '_None._');

/** Generic structured value → markdown (used for briefs and other free-form objects). */
export function mdValue(v: unknown, depth = 0): string {
  if (v === null || v === undefined || v === '') return '_None._';
  if (Array.isArray(v)) {
    if (!v.length) return '_None._';
    if (v.every((x) => typeof x !== 'object' || x === null)) return mdList(v);
    return v.map((x) => `- ${Object.entries(obj(x)).map(([k, val]) => `**${mdText(humanize(k))}:** ${mdText(typeof val === 'object' ? JSON.stringify(val) : val)}`).join('; ')}`).join('\n');
  }
  if (typeof v === 'object') {
    if (depth > 1) return mdText(JSON.stringify(v));
    return Object.entries(v as Record<string, unknown>).map(([k, val]) => `**${mdText(humanize(k))}**\n\n${mdValue(val, depth + 1)}`).join('\n\n');
  }
  return mdText(v);
}
export const humanize = (k: string) => k.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

// ------------------------------------------------------------------ mermaid
/** A mermaid label inside double quotes: entity codes for the characters mermaid would parse. */
export function mmLabel(v: unknown, max = 80): string {
  let s = str(v).replace(/\s+/g, ' ').trim();
  if (s.length > max) s = `${s.slice(0, max - 1)}…`;
  // strip what mermaid parses as syntax first, then entity-encode (entity codes end with `;`)
  s = s.replace(/[[\]{}()|`;#]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.replace(/&/g, '#amp;').replace(/"/g, '#quot;').replace(/</g, '#lt;').replace(/>/g, '#gt;') || '-';
}
/** A mermaid identifier: [A-Za-z0-9_], never empty, never a keyword. */
export function mmId(v: unknown, prefix = 'n'): string {
  const s = str(v).replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return `${prefix}_${s || 'x'}`;
}
/** ERD entity / attribute token: letters, digits, `_` and `-` (mermaid erDiagram grammar). */
export function erToken(v: unknown, fallback = 'x'): string {
  const s = str(v).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^[_-]+|[_-]+$/g, '').slice(0, 60);
  return /^[A-Za-z]/.test(s) ? s : s ? `e_${s}` : fallback;
}
/** Text inside an ERD attribute comment ("…"). */
export const erComment = (v: unknown) => str(v).replace(/["\n\r]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
