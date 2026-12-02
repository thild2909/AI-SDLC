import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { deliverablesZip, documentHtml, markdownToDocx, markdownToHtml, outlineOf, sectionsOf } from '../lib/deliverable-export';

const MD = `# PRD\n\nIntro text.\n\n## Goals\n- one **bold**\n- two\n\n## Goals\n\n\`\`\`\n# not a heading\n\`\`\`\n\n| Id | Text |\n|---|---|\n| BR-1 | <script>x</script> |\n`;

describe('outline', () => {
  it('lists headings outside code with unique ids', () => {
    expect(outlineOf(MD)).toEqual([{ id: 'prd', level: 1, text: 'PRD' }, { id: 'goals', level: 2, text: 'Goals' }, { id: 'goals-2', level: 2, text: 'Goals' }]);
  });
  it('splits sections with the same ids', () => {
    expect(sectionsOf(MD).map((s) => s.id)).toEqual(['prd', 'goals', 'goals-2']);
  });
});

describe('html export', () => {
  it('escapes agent text and renders tables, lists and code', () => {
    const h = markdownToHtml(MD);
    expect(h).not.toContain('<script>');
    expect(h).toContain('&lt;script&gt;');
    expect(h).toContain('<table>');
    expect(h).toContain('<li>one <strong>bold</strong></li>');
    expect(h).toContain('<pre><code># not a heading</code></pre>');
    expect(documentHtml('A <b>', MD)).toContain('<title>A &lt;b&gt;</title>');
  });
});

describe('docx export', () => {
  it('produces an Office Open XML package with headings, table and escaped text', async () => {
    const blob = await markdownToDocx('PRD', MD);
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    expect(Object.keys(zip.files)).toEqual(expect.arrayContaining(['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/styles.xml']));
    const doc = await zip.file('word/document.xml')!.async('string');
    expect(doc).toContain('<w:pStyle w:val="Title"/>');
    expect(doc).toContain('<w:pStyle w:val="Heading1"/>');
    expect(doc).toContain('<w:tbl>');
    expect(doc).toContain('&lt;script&gt;');
  });
});

describe('zip of all deliverables', () => {
  it('writes one folder per step, screens and an index', async () => {
    const blob = await deliverablesZip('wi_1', 'Login', [
      { step: 1, stepTitle: 'Requirement Analysis', kind: 'business_requirements', title: 'Business Requirements', format: 'markdown', content: '# BR' },
      { step: 4, stepTitle: 'UI/UX Design', kind: 'wireframes', title: 'Wireframes', format: 'html', content: '<html></html>', screens: [{ id: 's1', name: 'Sign in', html: '<p>x</p>' }] },
    ]);
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const names = Object.keys(zip.files);
    expect(names).toEqual(expect.arrayContaining(['wi_1-deliverables/README.md', 'wi_1-deliverables/1-Requirement-Analysis/business_requirements.md',
      'wi_1-deliverables/4-UI-UX-Design/wireframes.html', 'wi_1-deliverables/4-UI-UX-Design/wireframes-screens/01-Sign-in.html']));
  });
});

describe('review fixes', () => {
  it('table cells keep escaped pipes as text', async () => {
    const { tableCells } = await import('../lib/markdown-table');
    expect(tableCells('| a | string \\| null | c |')).toEqual(['a', 'string | null', 'c']);
    expect(tableCells('|x|y|')).toEqual(['x', 'y']);
  });
  it('zip paths cannot escape the archive; CSV cells cannot run formulas', async () => {
    const { zipPath, tablesCsv } = await import('../components/deliverables/share');
    expect(zipPath('../../etc/passwd')).toBe('etc/passwd');
    expect(zipPath('/src/./a.ts')).toBe('src/a.ts');
    expect(zipPath('C:\\x\\y.ts')).toBe('C_/x/y.ts');
    expect(tablesCsv([{ title: 'T', columns: ['a'], rows: [['=HYPERLINK("x")'], ['-1+2'], ['ok']] }])).toBe('T\na\n"\'=HYPERLINK(""x"")"\n\'-1+2\nok');
  });
});
