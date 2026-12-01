import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import { attachmentError, attachmentKind } from '../lib/chat';
import { docFamily, extractDocument, rtfToText, wordHtmlToMarkdown, xmlToText } from '../lib/server/document-extract';

const b64 = async (zip: JSZip) => (await zip.generateAsync({ type: 'nodebuffer' })).toString('base64');

async function minimalDocx(paragraphs: string[]): Promise<string> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`);
  return b64(zip);
}

describe('attachment kinds', () => {
  it('accepts office documents, archives and many text formats; explains the rest', () => {
    expect(attachmentKind('Mind Supernova 25126.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('document');
    expect(attachmentKind('EFBR_MASTER_1126.xlsm', 'application/vnd.ms-excel.sheet.macroEnabled.12')).toBe('document');
    expect(attachmentKind('deck.pptx', '')).toBe('document');
    expect(attachmentKind('notes.ipynb', '')).toBe('text');
    expect(attachmentKind('logo.svg', 'image/svg+xml')).toBe('text');
    expect(attachmentKind('a.pdf', 'application/pdf')).toBe('pdf');
    expect(attachmentError({ name: 'old.doc', mediaType: 'application/msword', size: 10 })).toMatch(/save it as \.docx/);
    expect(attachmentError({ name: 'call.mp3', mediaType: 'audio/mpeg', size: 10 })).toMatch(/audio \/ video/);
    expect(attachmentError({ name: 'big.xlsx', mediaType: '', size: 8 * 1024 * 1024 })).toMatch(/too large/);
    expect(attachmentError({ name: 'ok.xlsx', mediaType: '', size: 1024 })).toBeNull();
  });
  it('maps extensions to converter families', () => {
    expect(['a.docm', 'b.xlsb', 'c.ppsx', 'd.odt', 'e.odp', 'f.epub', 'g.rtf', 'h.zip', 'i.pdf', 'j.exe'].map(docFamily))
      .toEqual(['word', 'sheet', 'slides', 'odt', 'odp', 'epub', 'rtf', 'zip', 'pdf', null]);
  });
});

describe('document extraction', () => {
  it('Word → markdown-ish text', async () => {
    const x = await extractDocument('report.docx', await minimalDocx(['Quarterly report', 'Revenue grew 12%']));
    expect(x.text).toContain('Quarterly report');
    expect(x.text).toContain('Revenue grew 12%');
    expect(x.summary).toMatch(/Word document "report.docx"/);
  });

  it('spreadsheet → CSV per sheet, macro-enabled name noted, large sheets truncated', async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Item', 'Qty'], ['Bolt', 4], ['Nut', 7]]), 'Stock');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(Array.from({ length: 2500 }, (_, i) => [i])), 'Big');
    const data = Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer).toString('base64');
    const x = await extractDocument('EFBR_MASTER.xlsm', data);
    expect(x.text).toContain('## Sheet "Stock" (3 rows × 2 columns; CSV)');
    expect(x.text).toContain('Bolt,4');
    expect(x.summary).toMatch(/macros are never read or run/);
    expect(x.summary).toMatch(/sheet "Big" limited to 2000/);
  });

  it('PowerPoint → text per slide with speaker notes', async () => {
    const zip = new JSZip();
    zip.file('ppt/slides/slide2.xml', '<p:sld><a:t>Roadmap</a:t><a:t>Q3 &amp; Q4</a:t></p:sld>');
    zip.file('ppt/slides/slide1.xml', '<p:sld><a:t>Welcome</a:t></p:sld>');
    zip.file('ppt/notesSlides/notesSlide1.xml', '<p:notes><a:t>Say hi</a:t></p:notes>');
    const x = await extractDocument('deck.pptx', await b64(zip));
    expect(x.text).toMatch(/## Slide 1\nWelcome\nSpeaker notes: Say hi/);
    expect(x.text).toMatch(/## Slide 2\nRoadmap Q3 & Q4/);
  });

  it('ZIP → listing + text files, binaries skipped', async () => {
    const zip = new JSZip();
    zip.file('src/app.ts', 'export const x = 1;');
    zip.file('img/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]));
    const x = await extractDocument('code.zip', await b64(zip));
    expect(x.text).toContain('- img/logo.png');
    expect(x.text).toContain('## src/app.ts');
    expect(x.text).toContain('export const x = 1;');
    expect(x.text).not.toContain('PNG');
  });

  it('refuses archives that would inflate past the limit (zip bomb guard)', async () => {
    const zip = new JSZip();
    zip.file('zeros.txt', Buffer.alloc(70 * 1024 * 1024));
    await expect(extractDocument('bomb.zip', await b64(zip))).rejects.toThrow(/safety limit/);
  });

  it('helpers: XML, RTF and Word HTML conversions', () => {
    expect(xmlToText('<text:p>Hello</text:p><text:p>World &amp; co</text:p>')).toBe('Hello\nWorld & co');
    expect(rtfToText('{\\rtf1\\ansi{\\fonttbl\\f0 Arial;}\\f0 Hello\\par World}')).toContain('Hello\nWorld');
    expect(wordHtmlToMarkdown('<h1>Title</h1><table><tr><td>a</td><td>b</td></tr></table><ul><li>x</li></ul>')).toBe('# Title\n\n| a | b |\n\n- x');
  });
});
