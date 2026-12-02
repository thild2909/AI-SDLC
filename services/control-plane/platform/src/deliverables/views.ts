/**
 * Preview view data of deliverables (pure): code files with bounded diffs, design-system token sections parsed from
 * ui-spec `design_system[]` entries, and the markdown export of dashboard tabs. All values are plain JSON; any agent
 * text that ends up in HTML is escaped by the caller (render.ts escapeHtml).
 */
import { mdTable, mdText, str } from './render.js';
import type { CodeFile, CodeViewData, DashboardTab, DesignSectionKey, DesignSystemViewData, DesignToken } from './derive.js';

// ------------------------------------------------------------------ code
/** Total diff/content budget of one code view (the console renders it inline). */
export const CODE_VIEW_BUDGET = 400 * 1024;
const LANG: Record<string, string> = {
  ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx', mjs: 'javascript', cjs: 'javascript', py: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', rb: 'ruby',
  php: 'php', cs: 'csharp', sql: 'sql', json: 'json', yml: 'yaml', yaml: 'yaml', md: 'markdown', html: 'html', css: 'css', scss: 'scss', sh: 'bash', toml: 'toml', proto: 'protobuf',
  tf: 'hcl', vue: 'vue', svelte: 'svelte', swift: 'swift', xml: 'xml', dockerfile: 'dockerfile',
};
export function languageOf(path: string): string | undefined {
  const base = path.split('/').pop() ?? path;
  if (/^dockerfile$/i.test(base)) return 'dockerfile';
  if (/^makefile$/i.test(base)) return 'makefile';
  const ext = /\.([A-Za-z0-9]+)$/.exec(base)?.[1]?.toLowerCase();
  return ext ? LANG[ext] : undefined;
}
const codeStatus = (s: string): CodeFile['status'] => (s === 'added' ? 'added' : s === 'deleted' ? 'deleted' : 'modified');

/** Files → code view: diffs kept in order until the budget is spent; later diffs are dropped and flagged. */
export function codeView(files: Array<{ path: string; status: string; diff?: string; content?: string }>, summary?: string, budget = CODE_VIEW_BUDGET): CodeViewData {
  let left = budget;
  let truncated = false;
  const out: CodeFile[] = files.map((f) => {
    const file: CodeFile = { path: f.path, status: codeStatus(f.status) };
    const lang = languageOf(f.path);
    if (lang) file.language = lang;
    for (const key of ['diff', 'content'] as const) {
      const text = f[key];
      if (!text) continue;
      const size = Buffer.byteLength(text, 'utf8');
      if (size <= left) { file[key] = text; left -= size; } else {
        if (left > 1024) { file[key] = `${Buffer.from(text, 'utf8').subarray(0, left).toString('utf8').replace(/�$/, '')}\n… (truncated)`; left = 0; }
        file.truncated = true; truncated = true;
      }
    }
    return file;
  });
  return { files: out, ...(summary ? { summary } : {}), ...(truncated ? { truncated: true } : {}) };
}

// ------------------------------------------------------------------ design system
const SECTION_TITLES: Record<DesignSectionKey, string> = {
  overview: 'Overview', colors: 'Colors', typography: 'Typography', spacing: 'Spacing', radius: 'Radius', shadows: 'Shadows', components: 'Components', assets: 'Assets',
};
const COLOR_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|rgba?\(\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)|hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)/;
const SIZE_RE = /-?\d+(?:\.\d+)?(?:px|rem|em|pt)\b/;
const SHADOW_RE = /(?:inset\s+)?-?\d+(?:px)?\s+-?\d+(?:px)?\s+\d+(?:px)?(?:\s+-?\d+(?:px)?)?\s+(?:#[0-9a-fA-F]{3,8}|rgba?\([^)]{5,40}\))/;

/** A strictly validated CSS colour (safe to put in a style attribute), else null. */
export function safeColor(v: string): string | null {
  const m = COLOR_RE.exec(v);
  return m && m[0] === v.trim() ? m[0] : null;
}
/** A safe font family list (letters, digits, spaces, commas, hyphens, quotes removed), else null. */
export function safeFont(v: string): string | null {
  const s = v.replace(/["']/g, '').trim();
  return /^[A-Za-z0-9 ,-]{2,80}$/.test(s) ? s : null;
}

function classify(entry: string): DesignSectionKey {
  const t = entry.toLowerCase();
  if (/\b(shadow|elevation)\b/.test(t)) return 'shadows';
  if (/\b(radius|rounded|corner)\b/.test(t)) return 'radius';
  if (/\b(font|typeface|typography|type scale|heading|body text|line[- ]height|letter[- ]spacing|font-weight)\b/.test(t)) return 'typography';
  if (COLOR_RE.test(entry) || /\b(colou?r|palette)\b/.test(t)) return 'colors';
  if (/\b(spacing|space|gap|padding|margin|gutter|grid unit)\b/.test(t)) return 'spacing';
  if (/\b(icon|logo|illustration|image|asset|avatar)\b/.test(t)) return 'assets';
  if (/\b(button|input|card|modal|dialog|table|nav|navbar|component|badge|toast|form|dropdown|select|tab|tabs|chip|tooltip|alert|banner|list|menu|checkbox|switch|toggle)\b/.test(t)) return 'components';
  return 'overview';
}
function splitEntry(entry: string): { name: string; rest: string } {
  const m = /^([^:=—–]{1,60}?)\s*[:=—–]\s*(.+)$/s.exec(entry);
  return m ? { name: m[1]!.trim(), rest: m[2]!.trim() } : { name: entry.trim(), rest: '' };
}

/** ui-spec `design_system[]` entries → token sections (colours / typography / spacing / radius / shadows / components / assets). */
export function designSystemSections(entries: string[], accessibility: string[] = []): DesignSystemViewData {
  const buckets = new Map<DesignSectionKey, DesignToken[]>();
  for (const e of entries) {
    const key = classify(e);
    const { name, rest } = splitEntry(e);
    let value = rest || name;
    if (key === 'colors') value = COLOR_RE.exec(e)?.[0] ?? value;
    else if (key === 'shadows') value = SHADOW_RE.exec(e)?.[0] ?? value;
    else if (key === 'spacing' || key === 'radius') value = SIZE_RE.exec(e)?.[0] ?? value;
    else if (key === 'typography') value = rest || name;
    const tok: DesignToken = { name: name.slice(0, 120), value: value.slice(0, 200) };
    if (rest && rest !== value) tok.description = rest.slice(0, 300);
    const l = buckets.get(key) ?? [];
    l.push(tok);
    buckets.set(key, l);
  }
  const overview = [`${entries.length} design-system entr${entries.length === 1 ? 'y' : 'ies'} reused by the UI spec.`];
  if (accessibility.length) overview.push('', '**Accessibility**', '', ...accessibility.map((a) => `- ${mdText(a)}`));
  const sections: DesignSystemViewData['sections'] = [{ key: 'overview', title: SECTION_TITLES.overview, markdown: overview.join('\n'), ...(buckets.get('overview')?.length ? { tokens: buckets.get('overview') } : {}) }];
  for (const key of ['colors', 'typography', 'spacing', 'radius', 'shadows', 'components', 'assets'] as const) {
    const toks = buckets.get(key);
    if (toks?.length) sections.push({ key, title: SECTION_TITLES[key], tokens: toks });
  }
  return { sections };
}
export function designSystemMarkdown(title: string, v: DesignSystemViewData): string {
  return [`# ${title}`, ...v.sections.map((s) => [`## ${s.title}`, s.markdown ?? '', s.tokens?.length ? mdTable(['Token', 'Value', 'Description'], s.tokens.map((t) => [t.name, t.value, t.description])) : ''].filter(Boolean).join('\n\n'))].join('\n\n');
}
/** Theme of the hi-fi UI designs: first colour token = primary, first font family; neutral defaults. */
export function themeOf(v: DesignSystemViewData | null): { primary: string; font: string } {
  const toks = (k: DesignSectionKey) => v?.sections.find((s) => s.key === k)?.tokens ?? [];
  const primary = toks('colors').map((t) => safeColor(t.value)).find((x): x is string => !!x) ?? '#0969da';
  const fontTok = toks('typography').map((t) => /(?:font(?:[- ]family)?|typeface)\s*[:=]?\s*([A-Za-z][A-Za-z0-9 ,'"-]{1,60})/i.exec(`${t.name}: ${t.value}`)?.[1] ?? '').map((f) => safeFont(f.split(/\s+\d/)[0] ?? '')).find((x): x is string => !!x);
  return { primary, font: fontTok ?? 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif' };
}

// ------------------------------------------------------------------ dashboard
export const cells = (row: unknown[]): string[] => row.map((v) => (v === undefined || v === null ? '' : str(v)));
export function dashboardMarkdown(title: string, tabs: DashboardTab[]): string {
  const parts = [`# ${title}`];
  for (const t of tabs) {
    parts.push(`## ${mdText(t.title)}`);
    if (t.tiles?.length) parts.push(mdTable(['Measure', 'Value', 'Note'], t.tiles.map((x) => [x.label, x.value, x.note])));
    for (const tb of t.tables ?? []) parts.push(`### ${mdText(tb.title)}`, mdTable(tb.columns, tb.rows));
    for (const s of t.series ?? []) parts.push(`### ${mdText(s.title)}${s.unit ? ` (${mdText(s.unit)})` : ''}`, mdTable(['x', 'y'], s.points.map((p) => [p.x, p.y])));
  }
  return parts.join('\n\n');
}
