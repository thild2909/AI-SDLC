import { describe, expect, it } from 'vitest';
import { codeForHttp, describeTurnFailure, normalizeTurnCode, proposalRecovery, retryHistory, toTurns, type TurnSource } from '../lib/chat-recovery';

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
    expect(describeTurnFailure('UNAUTHORIZED', false)).toMatchObject({ retry: false, fixHref: expect.stringContaining('/api/auth/expired') });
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
