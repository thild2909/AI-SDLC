import { describe, expect, it } from 'vitest';
import { ApiFacade, type Caller } from '../src/api/facade.js';
import * as S from '../src/api/schemas.js';
import type { InboxItem } from '../src/inbox/types.js';

const caller: Caller = { tenantId: 't1', principal: { id: 'ann', kind: 'human', roles: ['admin'] }, roles: ['admin'] };
const item = (itemId: string, status: InboxItem['status'], createdAt: string): InboxItem => ({
  itemId, tenantId: 't1', kind: 'question', status, title: itemId, requestedBy: 'o', payload: { question: 'q?', options: [{ id: 'a', label: 'A' }] } as never, escalationLevel: 0,
  createdAt, slaDueAt: createdAt, expiresAt: createdAt,
});

describe('REST/tRPC input parsing', () => {
  it('work-item cancel requires a non-blank reason; spec versions are positive integers', () => {
    expect(S.CancelInput.safeParse({}).success).toBe(false);
    expect(S.CancelInput.safeParse({ reason: '  ' }).success).toBe(false);
    expect(S.CancelInput.parse({ reason: ' scope moved ' }).reason).toBe('scope moved');
    for (const bad of ['abc', '0', '-1', '1.5', '']) expect(S.Version.safeParse(bad).success).toBe(false);
    expect(S.Version.parse('3')).toBe(3);
    expect(S.ListInboxQuery.parse({ status: 'cancelled' }).status).toBe('cancelled');
  });
  it('the facade refuses to cancel without a reason (no default note bypassing the note-required guard)', async () => {
    const calls: unknown[] = [];
    const f = new ApiFacade({ lifecycle: { cancelWorkItem: async (...a: unknown[]) => { calls.push(a); } } } as never);
    await expect(f.cancelWorkItem(caller, 'wi1', '')).rejects.toBeDefined();
    expect(calls).toHaveLength(0);
  });
});

describe('inbox view: cancelled items are not shown as decided', () => {
  it('maps status and filters by cancelled', async () => {
    const items = [item('q_open', 'open', '2026-01-01'), item('q_ans', 'answered', '2026-01-02'), item('q_cxl', 'cancelled', '2026-01-03'), item('q_exp', 'expired', '2026-01-04')];
    const f = new ApiFacade({ inbox: { list: async (_t: string, q: { status?: string }) => items.filter((i) => !q.status || i.status === q.status) } } as never);
    const all = await f.listInbox(caller, {});
    expect(Object.fromEntries(all.items.map((i) => [i.inboxItemId, i.status]))).toEqual({ q_open: 'open', q_ans: 'decided', q_cxl: 'cancelled', q_exp: 'expired' });
    expect((await f.listInbox(caller, { status: 'cancelled' })).items.map((i) => i.inboxItemId)).toEqual(['q_cxl']);
    expect((await f.listInbox(caller, { status: 'decided' })).items.map((i) => i.inboxItemId)).toEqual(['q_ans']);
  });
});
