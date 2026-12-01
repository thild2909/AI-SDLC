import { describe, expect, it } from 'vitest';
import { inboxCounts, orderInbox, pickSelected } from '../lib/inbox';

const item = (id: string, o: Partial<{ status: string; slaDueAt: string; createdAt: string; escalationLevel: number; kind: string }> = {}) =>
  ({ inboxItemId: id, kind: 'question', status: 'open', slaDueAt: '2026-12-02T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z', escalationLevel: 0, ...o });

describe('inbox queue', () => {
  it('open before closed; escalated, then earliest deadline first', () => {
    const out = orderInbox([
      item('closed', { status: 'decided', createdAt: '2026-12-05T00:00:00.000Z' }),
      item('later', { slaDueAt: '2026-12-03T00:00:00.000Z' }),
      item('overdue', { slaDueAt: '2026-11-30T00:00:00.000Z' }),
      item('escalated', { slaDueAt: '2026-12-09T00:00:00.000Z', escalationLevel: 2 }),
    ]);
    expect(out.map((i) => i.inboxItemId)).toEqual(['escalated', 'overdue', 'later', 'closed']);
  });
  it('counts open items per kind and overdue ones', () => {
    const now = new Date('2026-12-01T12:00:00.000Z');
    const c = inboxCounts([
      item('a', { kind: 'approval', slaDueAt: '2026-12-01T00:00:00.000Z' }),
      item('b', { kind: 'approval' }),
      item('c', { kind: 'escalation' }),
      item('d', { status: 'decided', kind: 'question' }),
    ], now);
    expect(c).toEqual({ total: 3, overdue: 1, byKind: { question: 0, approval: 2, escalation: 1 } });
  });
  it('selects the requested item, else the first', () => {
    const list = [item('x'), item('y')];
    expect(pickSelected(list, 'y')?.inboxItemId).toBe('y');
    expect(pickSelected(list, 'gone')?.inboxItemId).toBe('x');
    expect(pickSelected([], 'y')).toBeNull();
  });
});
