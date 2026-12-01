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
