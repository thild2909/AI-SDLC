/**
 * Server-side extraction of office / rich documents attached in the Workspace chat (server-only), the way ChatGPT and
 * Claude handle them: the model receives the document's text and tables, not the binary.
 *
 *  - Word (.docx .docm .dotx .dotm) → Markdown via mammoth (headings, lists, tables kept)
 *  - Excel / spreadsheets (.xlsx .xlsm .xlsb .xls .xltx .xltm .ods) → one CSV block per sheet via SheetJS
 *  - PowerPoint (.pptx .pptm .ppsx .potx) → text per slide (+ speaker notes)
 *  - OpenDocument text / presentation (.odt .odp), EPUB, RTF → plain text
 *  - ZIP → file listing + the text/code files inside
 *  - PDF → text (only for backends that cannot read PDFs natively, e.g. DeepSeek)
 *
 * Safety: macros (VBA in .xlsm/.docm/.pptm) are never read or executed; archives are size-checked before inflating
 * (zip-bomb guard); extracted text is capped and then screened for injected instructions like any other attachment.
 */
import JSZip from 'jszip';
import { TEXT_FILE_RE } from '../chat';

export const EXTRACT_LIMITS = {
  /** Characters of extracted text per file sent to the model. */
  maxChars: 400_000,
  /** Rows per sheet / slides / archive entries included. */
  maxRowsPerSheet: 2_000,
  maxColsPerRow: 60,
  maxSlides: 300,
  maxZipEntries: 400,
  /** Total uncompressed bytes an archive may expand to. */
  maxInflatedBytes: 60 * 1024 * 1024,
} as const;

export type DocFamily = 'word' | 'sheet' | 'slides' | 'odt' | 'odp' | 'epub' | 'rtf' | 'zip' | 'pdf';

export function docFamily(name: string): DocFamily | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  if (['docx', 'docm', 'dotx', 'dotm'].includes(ext)) return 'word';
  if (['xlsx', 'xlsm', 'xlsb', 'xls', 'xltx', 'xltm', 'ods'].includes(ext)) return 'sheet';
  if (['pptx', 'pptm', 'ppsx', 'ppsm', 'potx'].includes(ext)) return 'slides';
  if (ext === 'odt') return 'odt';
  if (ext === 'odp') return 'odp';
  if (ext === 'epub') return 'epub';
  if (ext === 'rtf') return 'rtf';
  if (ext === 'zip') return 'zip';
  if (ext === 'pdf') return 'pdf';
  return null;
}

export interface Extracted { text: string; truncated: boolean; summary: string }

const cap = (s: string, note: string[]): { text: string; truncated: boolean } => {
  if (s.length <= EXTRACT_LIMITS.maxChars) return { text: s, truncated: false };
  note.push(`truncated to the first ${EXTRACT_LIMITS.maxChars.toLocaleString('en-US')} characters`);
  return { text: s.slice(0, EXTRACT_LIMITS.maxChars), truncated: true };
};

const decodeEntities = (s: string) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
  .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&amp;/g, '&');

/** XML/HTML → readable text: block-level tags become line breaks, everything else is dropped. */
export function xmlToText(xml: string): string {
  return decodeEntities(xml
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(text:p|text:h|a:p|w:p|p|div|br|li|tr|h[1-6]|table:table-row)\b[^>]*\/?>/gi, '\n')
    .replace(/<(text:tab|w:tab|table:table-cell|td|th)\b[^>]*\/?>/gi, '\t')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Crude but safe RTF → text (control words and groups stripped). */
export function rtfToText(rtf: string): string {
  return rtf
    // header destinations (fonts, colours, styles, document info) carry no body text
    .replace(/\{\\(fonttbl|colortbl|stylesheet|info|listtable|listoverridetable|generator)\b(?:[^{}]|\{[^{}]*\})*\}/g, '')
    .replace(/\\par[d]?\b ?/g, '\n').replace(/\\line\b ?/g, '\n').replace(/\\tab\b ?/g, '\t')
    .replace(/\\'([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\u(-?\d+)\??/g, (_, d: string) => String.fromCharCode((Number(d) + 65536) % 65536))
    .replace(/\{\\\*[^{}]*\}/g, '').replace(/\\[a-z]+-?\d* ?/gi, '').replace(/[{}]/g, '')
    .replace(/\n{3,}/g, '\n\n').trim();
}

async function openZip(buf: Buffer): Promise<JSZip> {
  const zip = await JSZip.loadAsync(buf);
  let inflated = 0;
  let entries = 0;
  zip.forEach((_p, f) => {
    entries++;
    inflated += (f as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
  });
  if (entries > 20_000 || inflated > EXTRACT_LIMITS.maxInflatedBytes) throw new Error('archive expands beyond the safety limit');
  return zip;
}

const naturalSort = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

/** mammoth's HTML → light Markdown (headings, lists, tables as pipe rows, bold/italic dropped). */
export function wordHtmlToMarkdown(html: string): string {
  return decodeEntities(html
    .replace(/<img\b[^>]*>/gi, '[image]')
    .replace(/<h([1-6])\b[^>]*>/gi, (_, n: string) => `\n\n${'#'.repeat(Number(n))} `).replace(/<\/h[1-6]>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ').replace(/<\/(ul|ol)>/gi, '\n')
    .replace(/<tr\b[^>]*>/gi, '\n|').replace(/<\/t[dh]>/gi, ' |').replace(/<t[dh]\b[^>]*>/gi, ' ')
    .replace(/<\/table>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function word(buf: Buffer, note: string[]): Promise<string> {
  const mammoth = await import('mammoth');
  const r = await mammoth.convertToHtml({ buffer: buf });
  if (r.messages.some((m: { type: string }) => m.type === 'error')) note.push('some content could not be converted');
  return wordHtmlToMarkdown(r.value);
}

async function sheet(buf: Buffer, note: string[]): Promise<string> {
  const XLSX = await import('xlsx');
  // bookVBA:false → macro modules are not even loaded; cellFormula:false → values as cached in the file
  const wb = XLSX.read(buf, { type: 'buffer', bookVBA: false, cellFormula: false, cellHTML: false, dense: true });
  const out: string[] = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws) continue;
    const ref = ws['!ref'];
    if (!ref) { out.push(`## Sheet "${name}" (empty)`); continue; }
    const range = XLSX.utils.decode_range(ref);
    const rows = range.e.r - range.s.r + 1;
    const cols = range.e.c - range.s.c + 1;
    const limited = { ...range, e: { r: Math.min(range.e.r, range.s.r + EXTRACT_LIMITS.maxRowsPerSheet - 1), c: Math.min(range.e.c, range.s.c + EXTRACT_LIMITS.maxColsPerRow - 1) } };
    // sheet_to_csv has no range option: narrow !ref for the export, then restore it
    ws['!ref'] = XLSX.utils.encode_range(limited);
    const csv = XLSX.utils.sheet_to_csv(ws, { blankrows: false, strip: true });
    ws['!ref'] = ref;
    const cut = rows > EXTRACT_LIMITS.maxRowsPerSheet || cols > EXTRACT_LIMITS.maxColsPerRow;
    if (cut) note.push(`sheet "${name}" limited to ${Math.min(rows, EXTRACT_LIMITS.maxRowsPerSheet)}×${Math.min(cols, EXTRACT_LIMITS.maxColsPerRow)} of ${rows}×${cols}`);
    out.push(`## Sheet "${name}" (${rows} rows × ${cols} columns${cut ? ', truncated' : ''}; CSV)\n${csv}`);
  }
  if ((wb as unknown as { vbaraw?: unknown }).vbaraw) note.push('macros present but not read');
  return out.join('\n\n');
}

async function slides(buf: Buffer, note: string[]): Promise<string> {
  const zip = await openZip(buf);
  const slideFiles = Object.keys(zip.files).filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p)).sort(naturalSort);
  const out: string[] = [];
  for (const [i, p] of slideFiles.slice(0, EXTRACT_LIMITS.maxSlides).entries()) {
    const xml = await zip.file(p)!.async('string');
    const text = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeEntities(m[1]!)).join(' ').replace(/\s+/g, ' ').trim();
    const n = /slide(\d+)\.xml$/.exec(p)![1];
    const notesXml = await zip.file(`ppt/notesSlides/notesSlide${n}.xml`)?.async('string');
    const notes = notesXml ? [...notesXml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeEntities(m[1]!)).join(' ').replace(/\s+/g, ' ').trim() : '';
    out.push(`## Slide ${i + 1}\n${text || '(no text)'}${notes ? `\nSpeaker notes: ${notes}` : ''}`);
  }
  if (slideFiles.length > EXTRACT_LIMITS.maxSlides) note.push(`first ${EXTRACT_LIMITS.maxSlides} of ${slideFiles.length} slides`);
  return out.join('\n\n');
}

async function odf(buf: Buffer): Promise<string> {
  const zip = await openZip(buf);
  const xml = await zip.file('content.xml')?.async('string');
  if (!xml) throw new Error('content.xml missing');
  return xmlToText(xml);
}

async function epub(buf: Buffer, note: string[]): Promise<string> {
  const zip = await openZip(buf);
  const pages = Object.keys(zip.files).filter((p) => /\.(x?html?)$/i.test(p)).sort(naturalSort);
  const out: string[] = [];
  for (const p of pages.slice(0, EXTRACT_LIMITS.maxZipEntries)) out.push(xmlToText(await zip.file(p)!.async('string')));
  if (pages.length > EXTRACT_LIMITS.maxZipEntries) note.push(`first ${EXTRACT_LIMITS.maxZipEntries} chapters`);
  return out.filter(Boolean).join('\n\n');
}

async function archive(buf: Buffer, note: string[]): Promise<string> {
  const zip = await openZip(buf);
  const files = Object.values(zip.files).filter((f) => !f.dir).sort((a, b) => naturalSort(a.name, b.name));
  const listing = files.slice(0, EXTRACT_LIMITS.maxZipEntries).map((f) => `- ${f.name}`).join('\n');
  const parts = [`## Archive contents (${files.length} files)\n${listing}`];
  let budget = EXTRACT_LIMITS.maxChars;
  for (const f of files) {
    if (budget <= 0) { note.push('not every text file fits; included the first ones'); break; }
    if (!TEXT_FILE_RE.test(f.name.split('/').pop() ?? '')) continue;
    const t = await f.async('string');
    if (t.includes('\u0000')) continue;
    const chunk = t.slice(0, Math.min(budget, 100_000));
    parts.push(`## ${f.name}\n\`\`\`\n${chunk}\n\`\`\``);
    budget -= chunk.length;
  }
  return parts.join('\n\n');
}

async function pdf(buf: Buffer, note: string[]): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(new Uint8Array(buf));
  const { totalPages, text } = await extractText(doc, { mergePages: false });
  const pages = text.map((t, i) => `## Page ${i + 1}\n${t.trim()}`).join('\n\n');
  if (!pages.replace(/## Page \d+/g, '').trim()) note.push('no text layer (scanned PDF?) — content may be images only');
  note.push(`${totalPages} pages`);
  return pages;
}

const LABEL: Record<DocFamily, string> = {
  word: 'Word document', sheet: 'spreadsheet', slides: 'presentation', odt: 'OpenDocument text', odp: 'OpenDocument presentation',
  epub: 'EPUB book', rtf: 'RTF document', zip: 'ZIP archive', pdf: 'PDF',
};

/** Extract one document; throws with a user-readable message on failure. */
export async function extractDocument(name: string, base64: string): Promise<Extracted> {
  const family = docFamily(name);
  if (!family) throw new Error('unsupported document type');
  const buf = Buffer.from(base64, 'base64');
  const note: string[] = [];
  let raw: string;
  switch (family) {
    case 'word': raw = await word(buf, note); break;
    case 'sheet': raw = await sheet(buf, note); break;
    case 'slides': raw = await slides(buf, note); break;
    case 'odt': case 'odp': raw = await odf(buf); break;
    case 'epub': raw = await epub(buf, note); break;
    case 'rtf': raw = rtfToText(buf.toString('latin1')); break;
    case 'zip': raw = await archive(buf, note); break;
    case 'pdf': raw = await pdf(buf, note); break;
  }
  if (/\.(xlsm|xltm|docm|dotm|pptm|ppsm)$/i.test(name) && !note.includes('macros present but not read')) note.push('macros are never read or run');
  const { text, truncated } = cap(raw.trim(), note);
  const summary = `Extracted from ${LABEL[family]} "${name}" on the server${note.length ? ` (${note.join('; ')})` : ''}. Formatting is simplified.`;
  return { text: `[${summary}]\n\n${text || '(no text content found)'}`, truncated, summary };
}
