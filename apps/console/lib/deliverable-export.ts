/**
 * Export helpers for SDLC deliverables (Workspace preview → Share / Export): document outline, standalone HTML,
 * Word (.docx, WordprocessingML written with jszip — no extra dependency) and a ZIP of every record of a work item.
 * Pure string / byte builders; the browser-only parts (download, print) live in components/deliverables/share.tsx.
 */
import JSZip from 'jszip';
import { tableCells } from './markdown-table';

// ------------------------------------------------------------------ outline
export interface OutlineItem { id: string; level: number; text: string }

export const slug = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'section';

/** Headings (#, ##, ###) outside fenced code, with unique ids. */
export function outlineOf(markdown: string): OutlineItem[] {
  const out: OutlineItem[] = [];
  const used = new Map<string, number>();
  let fence = false;
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    if (/^```/.test(line.trim())) { fence = !fence; continue; }
    if (fence) continue;
    const m = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const text = m[2]!.replace(/[*`_]/g, '');
    const base = slug(text);
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    out.push({ id: n ? `${base}-${n + 1}` : base, level: m[1]!.length, text });
  }
  return out;
}

/** Splits markdown into sections at #/##/### headings (same ids as outlineOf); text before the first heading has id null. */
export function sectionsOf(markdown: string): Array<{ id: string | null; level: number; heading: string | null; body: string }> {
  const outline = outlineOf(markdown);
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: Array<{ id: string | null; level: number; heading: string | null; body: string[] }> = [{ id: null, level: 0, heading: null, body: [] }];
  let fence = false; let h = 0;
  for (const line of lines) {
    if (/^```/.test(line.trim())) fence = !fence;
    const m = !fence && /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) { const o = outline[h++]!; out.push({ id: o.id, level: o.level, heading: o.text, body: [] }); continue; }
    out[out.length - 1]!.body.push(line);
  }
  return out.map((s) => ({ ...s, body: s.body.join('\n').trim() })).filter((s) => s.heading || s.body);
}

// ------------------------------------------------------------------ html
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function inlineHtml(s: string): string {
  return escapeHtml(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
}

/** Minimal markdown → HTML (escaped) for standalone export / print: headings, lists, tables, code, paragraphs. */
export function markdownToHtml(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const html: string[] = [];
  const outline = outlineOf(md);
  let h = 0; let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^```/.test(line.trim())) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i]!.trim())) code.push(lines[i++]!);
      i++;
      html.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    const hm = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hm) {
      const lvl = hm[1]!.length;
      const id = lvl <= 3 ? outline[h++]?.id : undefined;
      html.push(`<h${lvl}${id ? ` id="${id}"` : ''}>${inlineHtml(hm[2]!)}</h${lvl}>`);
      i++; continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]!)) {
      const cells = tableCells;
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!)) rows.push(cells(lines[i++]!));
      html.push(`<table><thead><tr>${head.map((c) => `<th>${inlineHtml(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inlineHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i]!)) items.push(lines[i++]!.replace(/^\s*([-*]|\d+\.)\s+/, ''));
      html.push(`<${ordered ? 'ol' : 'ul'}>${items.map((x) => `<li>${inlineHtml(x)}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,6}\s|```|\s*([-*]|\d+\.)\s|\s*\|)/.test(lines[i]!)) para.push(lines[i++]!);
    if (!para.length) { para.push(line); i++; }
    html.push(`<p>${inlineHtml(para.join(' '))}</p>`);
  }
  return html.join('\n');
}

const DOC_CSS = `body{font:16px/1.65 ui-serif,Georgia,Cambria,serif;color:#1f1e1d;max-width:46rem;margin:2.5rem auto;padding:0 1.25rem}
h1,h2,h3{line-height:1.25;margin:1.6em 0 .5em}h1{font-size:2rem}h2{font-size:1.4rem}h3{font-size:1.15rem}
table{border-collapse:collapse;width:100%;font:14px/1.5 system-ui,sans-serif;margin:1em 0}th,td{border:1px solid #e8e6dc;padding:.4em .6em;text-align:left;vertical-align:top}th{background:#f5f4ed}
code{font:13px ui-monospace,Menlo,monospace;background:#f0eee6;padding:.1em .3em;border-radius:4px}pre{background:#f5f4ed;padding:1em;border-radius:8px;overflow:auto}pre code{background:none;padding:0}
.meta{font:13px system-ui,sans-serif;color:#6b6a66;margin-bottom:2rem}@media print{body{margin:0;max-width:none}}`;

/** A standalone, printable HTML document of a markdown deliverable. */
export function documentHtml(title: string, markdown: string, meta?: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${DOC_CSS}</style></head><body><h1>${escapeHtml(title)}</h1>${meta ? `<p class="meta">${escapeHtml(meta)}</p>` : ''}${markdownToHtml(markdown.replace(/^#\s+.+\n+/, ''))}</body></html>`;
}

// ------------------------------------------------------------------ docx
const xmlEsc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

/** Inline runs: **bold**, *italic*, `code`. */
function runs(text: string): string {
  const out: string[] = [];
  const re = /(\*\*[^*]+\*\*)|(`[^`]+`)|(\*[^*\s][^*]*\*)/g;
  let last = 0; let m: RegExpExecArray | null;
  const run = (t: string, props = '') => out.push(`<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}<w:t xml:space="preserve">${xmlEsc(t)}</w:t></w:r>`);
  while ((m = re.exec(text))) {
    if (m.index > last) run(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) run(tok.slice(2, -2), '<w:b/>');
    else if (tok.startsWith('`')) run(tok.slice(1, -1), '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="20"/>');
    else run(tok.slice(1, -1), '<w:i/>');
    last = m.index + tok.length;
  }
  if (last < text.length) run(text.slice(last));
  return out.join('');
}
const para = (text: string, style?: string, extra = '') => `<w:p>${style || extra ? `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${extra}</w:pPr>` : ''}${runs(text)}</w:p>`;

function markdownToDocxBody(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const body: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^```/.test(line.trim())) {
      i++;
      while (i < lines.length && !/^```/.test(lines[i]!.trim())) body.push(`<w:p><w:pPr><w:pStyle w:val="Code"/></w:pPr><w:r><w:t xml:space="preserve">${xmlEsc(lines[i++]!)}</w:t></w:r></w:p>`);
      i++; continue;
    }
    const hm = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hm) { body.push(para(hm[2]!, hm[1]!.length === 1 ? 'Title' : `Heading${Math.min(hm[1]!.length - 1, 3)}`)); i++; continue; }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1]!)) {
      const cells = tableCells;
      const rows = [cells(line)];
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!)) rows.push(cells(lines[i++]!));
      const border = '<w:tblBorders>' + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((b) => `<w:${b} w:val="single" w:sz="4" w:space="0" w:color="D9D7CE"/>`).join('') + '</w:tblBorders>';
      body.push(`<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/>${border}</w:tblPr>${rows.map((r, ri) => `<w:tr>${r.map((c) => `<w:tc><w:tcPr>${ri === 0 ? '<w:shd w:val="clear" w:fill="F5F4ED"/>' : ''}</w:tcPr>${para(ri === 0 ? `**${c.replace(/\*\*/g, '')}**` : c)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`);
      body.push('<w:p/>');
      continue;
    }
    const lm = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (lm) { body.push(para(`${/\d/.test(lm[2]!) ? lm[2] : '•'} ${lm[3]}`, 'ListParagraph', `<w:ind w:left="${360 + Math.min(lm[1]!.length, 6) * 180}" w:hanging="360"/>`)); i++; continue; }
    if (!line.trim()) { i++; continue; }
    body.push(para(line.trim()));
    i++;
  }
  return body.join('');
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="44"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="320" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="23"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0"/><w:shd w:val="clear" w:fill="F5F4ED"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="19"/></w:rPr></w:style>
</w:styles>`;

/** A real .docx (Office Open XML) of a markdown deliverable. */
export async function markdownToDocx(title: string, markdown: string): Promise<Blob> {
  const md = /^#\s/.test(markdown.trimStart()) ? markdown : `# ${title}\n\n${markdown}`;
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>');
  zip.file('word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
  zip.file('docProps/core.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEsc(title)}</dc:title><dc:creator>MSN AI SDLC</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</dcterms:created></cp:coreProperties>`);
  zip.file('word/styles.xml', STYLES);
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${markdownToDocxBody(md)}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>`);
  return zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
}

// ------------------------------------------------------------------ zip of every record
export interface ExportRecord {
  step: number; stepTitle: string; kind: string; title: string; format: string; content: string;
  screens?: Array<{ id: string; name: string; html: string }> | undefined;
}

const EXT: Record<string, string> = { markdown: 'md', mermaid: 'mmd', html: 'html', json: 'json' };
const safeName = (s: string) => s.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'file';

/** All ready records of a work item: one folder per step, the source file of each + screen pages + an index. */
export async function deliverablesZip(workItemId: string, title: string, records: ExportRecord[]): Promise<Blob> {
  const zip = new JSZip();
  const root = zip.folder(safeName(`${workItemId}-deliverables`))!;
  const index: string[] = [`# ${title}`, '', `Work item \`${workItemId}\` · exported ${new Date().toISOString()}`, ''];
  for (const r of records) {
    const dir = root.folder(`${r.step}-${safeName(r.stepTitle)}`)!;
    const file = `${safeName(r.kind)}.${EXT[r.format] ?? 'txt'}`;
    dir.file(file, r.content);
    if (r.screens?.length) {
      const sd = dir.folder(`${safeName(r.kind)}-screens`)!;
      r.screens.forEach((s, i) => sd.file(`${String(i + 1).padStart(2, '0')}-${safeName(s.name || s.id)}.html`, s.html));
    }
    index.push(`- ${r.step}. ${r.stepTitle} → **${r.title}**: \`${r.step}-${safeName(r.stepTitle)}/${file}\``);
  }
  root.file('README.md', index.join('\n'));
  return zip.generateAsync({ type: 'blob' });
}
