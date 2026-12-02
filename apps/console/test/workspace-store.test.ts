import { describe, expect, it } from 'vitest';
import { PROPOSAL_TTL_MS, pickQueued, recoverThreads, sanitizeThreads } from '../components/workspace/store';
import type { Proposal, Thread } from '../components/workspace/types';

const action = { kind: 'start_work_item', input: { id: 'w1' } } as const;
const thread = (proposals: Proposal[], streaming = false): Thread => ({
  id: 't', title: 't', createdAt: 0, updatedAt: 1_000, mode: 'supervised',
  messages: [{ id: 'm', role: 'assistant', text: '', tools: [], proposals, ...(streaming ? { streaming: true, status: 'x' } : {}) }],
});

describe('recoverThreads', () => {
  it('fails proposals interrupted while executing and stops streams', () => {
    const [t] = recoverThreads([thread([{ id: 'p', action, rationale: 'r', state: 'running', at: 1_000 }], true)], 2_000);
    const m = t!.messages[0]!;
    expect(m.streaming).toBe(false);
    expect(m.errorCode).toBe('INTERRUPTED'); // the UI offers Retry / Continue for it
    expect(m.error).toMatch(/reloaded/);
    expect(m.proposals[0]).toMatchObject({ state: 'failed', result: expect.stringMatching(/Interrupted/) });
    expect(m.proposals[0]!.expired).toBeUndefined(); // still retryable
  });
  it('expires old pending proposals but keeps fresh ones and finished ones', () => {
    const now = 10 * PROPOSAL_TTL_MS;
    const [t] = recoverThreads([thread([
      { id: 'old', action, rationale: 'r', state: 'pending', at: now - PROPOSAL_TTL_MS - 1 },
      { id: 'new', action, rationale: 'r', state: 'pending', at: now - 1_000 },
      { id: 'done', action, rationale: 'r', state: 'done', at: 0 },
    ])], now);
    expect(t!.messages[0]!.proposals.map((p) => p.state)).toEqual(['failed', 'pending', 'done']);
    expect(t!.messages[0]!.proposals[0]!.expired).toBe(true); // never retried: ask for a fresh proposal
  });
  it('gives old saved interruptions an error code so they get Retry', () => {
    const old: Thread = { id: 't', title: 't', createdAt: 0, updatedAt: 1, mode: 'supervised',
      messages: [{ id: 'm', role: 'assistant', text: '', tools: [], proposals: [], error: 'Interrupted (page reloaded).' }] };
    expect(recoverThreads([old])[0]!.messages[0]!.errorCode).toBe('INTERRUPTED');
  });
  it('keeps an answer that runs on the server live (re-attached, not cut off)', () => {
    const live: Thread = { id: 't', title: 't', createdAt: 0, updatedAt: 1, mode: 'autonomous',
      messages: [{ id: 'm', role: 'assistant', text: 'partial', tools: [], proposals: [], streaming: true, runId: 'run-12345678', cursor: 7 }] };
    const m = recoverThreads([live])[0]!.messages[0]!;
    expect(m.streaming).toBe(true);
    expect(m.error).toBeUndefined();
    expect(m).toMatchObject({ runId: 'run-12345678', cursor: 7, status: expect.stringMatching(/Reconnecting/) });
  });
});

describe('sanitizeThreads (a bad stored entry never crashes the workspace)', () => {
  it('drops unusable entries and fills missing lists', () => {
    const out = sanitizeThreads([null, 5, { id: 'x' }, { id: 't', messages: [null, { id: 'm', role: 'assistant' }, { id: 'u', role: 'bot' }, { id: 'p', role: 'assistant', text: 'hi', proposals: [{ id: 'q' }, { id: 'ok', action: { kind: 'start_work_item', input: {} } }] }] }]);
    expect(out).toHaveLength(1);
    expect(out[0]!.messages.map((m) => m.id)).toEqual(['m', 'p']);
    expect(out[0]!.messages[0]).toMatchObject({ text: '', tools: [], proposals: [] });
    expect(out[0]!.messages[1]!.proposals.map((p) => p.id)).toEqual(['ok']);
    expect(out[0]!.mode).toBe('supervised');
    expect(sanitizeThreads({ not: 'an array' })).toEqual([]);
  });
});

describe('pickQueued (prompts typed while busy + automatic continuations)', () => {
  const base = (messages: Thread['messages'], queue: Thread['queue']): Thread => ({ id: 't', title: 't', createdAt: 0, updatedAt: 0, mode: 'supervised', messages, queue });
  const asst = (extra: Partial<Thread['messages'][number]> = {}) => ({ id: 'a', role: 'assistant' as const, text: '', tools: [], proposals: [], ...extra });
  it('waits while an answer runs, then sends in order', () => {
    const q = [{ id: '1', kind: 'user' as const, text: 'next' }, { id: '2', kind: 'user' as const, text: 'after' }];
    expect(pickQueued(base([asst({ streaming: true })], q))).toBeNull();
    expect(pickQueued(base([asst()], q))!.id).toBe('1');
  });
  it('an automatic continuation waits for the open cards, but a typed instruction goes first', () => {
    const pending = asst({ proposals: [{ id: 'p', action, rationale: '', state: 'pending' }] });
    const auto = { id: 'c', kind: 'auto' as const, text: 'continue', afterMsgId: 'a' };
    expect(pickQueued(base([pending], [auto]))).toBeNull();
    expect(pickQueued(base([pending], [auto, { id: 'u', kind: 'user', text: 'do X' }]))!.id).toBe('u');
    expect(pickQueued(base([asst({ proposals: [{ id: 'p', action, rationale: '', state: 'done' }] })], [auto]))!.id).toBe('c');
    // a recovery prompt (auto, not tied to cards) is not stuck behind a blocked continuation either
    expect(pickQueued(base([pending], [auto, { id: 'r', kind: 'auto', text: 'recover' }]))!.id).toBe('r');
  });
});
