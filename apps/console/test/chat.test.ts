import { describe, expect, it } from 'vitest';
import { parseNdjson, trimHistory } from '../lib/chat';
import { isActive, parseMode } from '../lib/nav';

describe('parseNdjson', () => {
  it('parses complete lines and keeps the partial tail', () => {
    const { events, rest } = parseNdjson('{"type":"text","delta":"a"}\n{"type":"status","text":"x"}\n{"type":"te');
    expect(events).toEqual([{ type: 'text', delta: 'a' }, { type: 'status', text: 'x' }]);
    expect(rest).toBe('{"type":"te');
  });
  it('skips blank and malformed lines', () => {
    const { events, rest } = parseNdjson('\nnot json\n{"type":"done","stopReason":null,"model":null}\n');
    expect(events).toHaveLength(1);
    expect(rest).toBe('');
  });
});

describe('trimHistory', () => {
  it('drops leading assistant turns and empty text', () => {
    expect(trimHistory([{ role: 'assistant', text: 'hi' }, { role: 'user', text: ' ' }, { role: 'user', text: 'q' }])).toEqual([{ role: 'user', text: 'q' }]);
  });
  it('merges consecutive same-role turns without mutating input', () => {
    const input = [{ role: 'user' as const, text: 'a' }, { role: 'user' as const, text: 'b' }, { role: 'assistant' as const, text: 'c' }];
    expect(trimHistory(input)).toEqual([{ role: 'user', text: 'a\n\nb' }, { role: 'assistant', text: 'c' }]);
    expect(input[0]!.text).toBe('a');
  });
  it('keeps only the last N turns', () => {
    const turns = Array.from({ length: 10 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', text: String(i) }));
    expect(trimHistory(turns, 4).map((t) => t.text)).toEqual(['6', '7', '8', '9']);
  });
});

describe('nav helpers', () => {
  it('matches the home route exactly and nested routes by prefix', () => {
    expect(isActive('/', '/')).toBe(true);
    expect(isActive('/work', '/')).toBe(false);
    expect(isActive('/work/abc', '/work')).toBe(true);
    expect(isActive('/workspace', '/work')).toBe(false);
  });
  it('defaults to supervised mode', () => {
    expect(parseMode(null)).toBe('supervised');
    expect(parseMode('autonomous')).toBe('autonomous');
    expect(parseMode('rogue')).toBe('supervised');
  });
});

describe('questionsSignature', async () => {
  const { questionsSignature } = await import('../lib/work');
  it('is order-independent and changes when a question is answered or added', () => {
    const a = questionsSignature([{ questionId: 'q2', status: 'open' }, { questionId: 'q1', status: 'open' }]);
    expect(a).toBe(questionsSignature([{ questionId: 'q1', status: 'open' }, { questionId: 'q2', status: 'open' }]));
    expect(questionsSignature([{ questionId: 'q1', status: 'answered' }, { questionId: 'q2', status: 'open' }])).not.toBe(a);
    expect(questionsSignature([{ questionId: 'q1', status: 'open' }])).not.toBe(a);
  });
});

describe('composer options & attachments', async () => {
  const { attachmentKind, attachmentsError, enabledToolNames, normalizeOptions, ATTACHMENT_LIMITS } = await import('../lib/chat');
  it('classifies supported files and rejects the rest', () => {
    expect(attachmentKind('a.png', 'image/png')).toBe('image');
    expect(attachmentKind('spec.pdf', '')).toBe('pdf');
    expect(attachmentKind('main.tsx', '')).toBe('text');
    expect(attachmentKind('notes.md', 'text/markdown')).toBe('text');
    expect(attachmentKind('Dockerfile', '')).toBe('text');
    expect(attachmentKind('photo.heic', 'image/heic')).toBeNull();
    expect(attachmentKind('app.exe', 'application/octet-stream')).toBeNull();
  });
  it('enforces per-file, count and total limits', () => {
    expect(attachmentsError([{ name: 'a.png', mediaType: 'image/png', size: 1000 }])).toBeNull();
    expect(attachmentsError([{ name: 'a.png', mediaType: 'image/png', size: ATTACHMENT_LIMITS.imageBytes + 1 }])).toMatch(/too large/);
    expect(attachmentsError(Array.from({ length: 11 }, (_, i) => ({ name: `${i}.txt`, mediaType: 'text/plain', size: 1 })))).toMatch(/At most/);
    const big = { name: 'a.pdf', mediaType: 'application/pdf', size: 4 * 1024 * 1024 };
    expect(attachmentsError([big, { ...big, name: 'b.pdf' }])).toMatch(/total/);
  });
  it('normalises options and maps plugins to tools', () => {
    expect(normalizeOptions({ plugins: ['kpis', 'bogus' as never] }).plugins).toEqual(['kpis']);
    expect(normalizeOptions(null).plugins.length).toBe(4);
    const tools = enabledToolNames(['kpis']);
    expect(tools.has('get_kpis')).toBe(true);
    expect(tools.has('list_projects')).toBe(true);
    expect(tools.has('create_work_item')).toBe(false);
  });
  it('keeps attachment-only turns and strips content from all but the last turn', async () => {
    const { trimHistory } = await import('../lib/chat');
    const img = { name: 'a.png', mediaType: 'image/png', size: 3, kind: 'image' as const, data: 'AAAA' };
    const out = trimHistory([
      { role: 'user', text: '', attachments: [img] }, { role: 'assistant', text: 'ok' }, { role: 'user', text: 'again', attachments: [img] },
    ]);
    expect(out).toHaveLength(3);
    expect(out[0]!.attachments![0]!.data).toBeUndefined();
    expect(out[2]!.attachments![0]!.data).toBe('AAAA');
  });
});
