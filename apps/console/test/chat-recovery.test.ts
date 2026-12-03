import { describe, expect, it } from 'vitest';
import { codeForHttp, describeTurnFailure, fitHistory, MAX_TURN_CHARS, MAX_TURNS, normalizeTurnCode, proposalRecovery, retryHistory, toTurns, type TurnSource } from '../lib/chat-recovery';

describe('turn failures always leave a way forward', () => {
  const codes = ['INTERRUPTED', 'NETWORK', 'RATE_LIMITED', 'MAX_COST', 'MAX_ITERATIONS', 'TRUNCATED', 'NOT_CONFIGURED', 'UNAUTHORIZED', 'FORBIDDEN', 'BAD_REQUEST', 'INTERNAL', 'SOMETHING_NEW', undefined];
  it.each(codes)('%s offers retry, continue or a fix link', (code) => {
    const f = describeTurnFailure(code, true);
    expect(f.retry || f.continue || !!f.fixHref).toBe(true);
  });
  it('interrupted by a reload: retry, and continue when there is partial work', () => {
    expect(describeTurnFailure('INTERRUPTED', false)).toMatchObject({ tone: 'warn', retry: true, continue: false });
    expect(describeTurnFailure('INTERRUPTED', true).continue).toBe(true);
  });
  it('limits continue instead of retrying; config and session errors point to the fix', () => {
    expect(describeTurnFailure('MAX_ITERATIONS', true)).toMatchObject({ retry: false, continue: true, fixHref: '/settings/assistant' });
    expect(describeTurnFailure('NOT_CONFIGURED', false)).toMatchObject({ retry: true, fixHref: '/settings/assistant' });
    expect(describeTurnFailure('UNAUTHORIZED', false)).toMatchObject({ retry: true, fixHref: expect.stringContaining('/api/auth/expired') });
  });
  it('unknown codes are treated as generic errors', () => {
    expect(normalizeTurnCode('WHATEVER')).toBe('INTERNAL');
    expect(describeTurnFailure(null, false).title).toBe('Something went wrong');
  });
  it('maps HTTP failures of /api/chat', () => {
    expect([null, 429, 401, 403, 413, 500, 502].map((s) => codeForHttp(s))).toEqual(['NETWORK', 'RATE_LIMITED', 'UNAUTHORIZED', 'FORBIDDEN', 'BAD_REQUEST', 'INTERNAL', 'INTERNAL']);
  });
  it('too many running answers offers stopping them (never a dead end)', () => {
    expect(codeForHttp(429, 'TOO_MANY_RUNS')).toBe('TOO_MANY_RUNS');
    expect(describeTurnFailure('TOO_MANY_RUNS', false)).toMatchObject({ retry: true, stopOthers: true });
  });
});

describe('retry history', () => {
  const msgs: TurnSource[] = [
    { role: 'user', text: 'first question' },
    { role: 'assistant', text: 'first answer' },
    { role: 'user', text: 'second question', attachments: [{ name: 'a.pdf', mediaType: 'application/pdf', size: 10, kind: 'pdf' }] },
    { role: 'assistant', text: '', error: 'boom' },
    { role: 'user', variant: 'note', text: 'Confirmed X' },
    { role: 'assistant', text: 'partial', error: 'cut' },
  ];
  it('re-asks the question right before the failed answer, without later turns', () => {
    const r = retryHistory(msgs, 3)!;
    expect(r.history.map((t) => t.text)).toEqual(['first question', 'first answer', 'second question']);
    expect(r.hadAttachments).toBe(true);
  });
  it('a note before the failed answer is re-sent as a workspace note; failed answers without text are dropped', () => {
    const r = retryHistory(msgs, 5)!;
    expect(r.history.at(-1)).toEqual({ role: 'user', text: '[Workspace note] Confirmed X' });
    expect(r.history.some((t) => t.text === '')).toBe(false);
  });
  it('nothing to retry for a user message or a first message', () => {
    expect(retryHistory(msgs, 2)).toBeNull();
    expect(retryHistory(msgs, 0)).toBeNull();
    expect(retryHistory([{ role: 'assistant', text: 'x' }, { role: 'assistant', text: '', error: 'e' }], 1)).toBeNull();
  });
  it('toTurns keeps failed answers that have text', () => {
    expect(toTurns([{ role: 'assistant', text: 'partial', error: 'cut' }])).toEqual([{ role: 'assistant', text: 'partial' }]);
  });
});

describe('proposal recovery', () => {
  it('failed → retry; expired → ask again; out-of-date page → reload; others → nothing', () => {
    expect(proposalRecovery({ state: 'failed' })).toBe('retry');
    expect(proposalRecovery({ state: 'failed', expired: true })).toBe('ask_again');
    expect(proposalRecovery({ state: 'failed', stale: true })).toBe('reload');
    for (const state of ['pending', 'running', 'done', 'rejected']) expect(proposalRecovery({ state })).toBeNull();
  });
});

describe('history fits the /api/chat limits (long conversations were refused with "invalid request")', () => {
  const long = (n: number): TurnSource[] => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `m${i}` }) as TurnSource);
  it('keeps the latest turns, room for the new question, starting on a user turn with a note', () => {
    const h = toTurns(long(450));
    for (let i = 1; i < h.length; i++) expect(h[i]!.role).not.toBe(h[i - 1]!.role);
    expect(h.length).toBeLessThanOrEqual(MAX_TURNS - 1);
    expect(h[0]).toMatchObject({ role: 'user', text: expect.stringContaining('older message(s) not resent') });
    expect(h[h.length - 1]!.text).toBe('m449');
  });
  it('a short conversation is unchanged', () => {
    expect(toTurns(long(10)).map((t) => t.text)).toEqual(long(10).map((t) => t.text));
  });
  it('clips an over-long message keeping its start and end', () => {
    const text = 'A'.repeat(30_000) + 'B'.repeat(30_000);
    const [t] = toTurns([{ role: 'assistant', text }]);
    expect(t!.text.length).toBeLessThanOrEqual(MAX_TURN_CHARS);
    expect(t!.text.startsWith('AAA')).toBe(true);
    expect(t!.text.endsWith('BBB')).toBe(true);
    expect(t!.text).toContain('omitted');
  });
  it('earlier turns never carry attachment content', () => {
    const [t] = toTurns([{ role: 'user', text: 'see file', attachments: [{ name: 'a.txt', mediaType: 'text/plain', size: 3, kind: 'text', text: 'abc' }] } as TurnSource]);
    expect(t!.attachments).toEqual([{ name: 'a.txt', mediaType: 'text/plain', size: 3, kind: 'text' }]);
  });
});

describe('the server-side thread that was refused (2026-12-03)', () => {
  it('119 turns with one 54 596-character answer fit every /api/chat limit', () => {
    const turns = Array.from({ length: 119 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: i === 117 ? 'x'.repeat(54_596) : `m${i}` }));
    const fit = fitHistory([...turns, { role: 'user', text: 'bạn tự lưu và làm tiếp cho tôi' }]);
    expect(fit.length).toBe(120);
    expect(fit.every((t) => t.text.length <= MAX_TURN_CHARS)).toBe(true);
    expect(fit[fit.length - 1]!.text).toBe('bạn tự lưu và làm tiếp cho tôi');
  });
});
