import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Thread } from '../components/workspace/types';

// fake platform `chats.*`
const server = { list: [] as { id: string; updatedAt: number }[], data: new Map<string, unknown>() };
vi.mock('@trpc/client', () => ({
  httpBatchLink: () => null,
  createTRPCClient: () => ({
    chats: {
      list: { query: async () => ({ items: server.list }) },
      get: { query: async ({ ids }: { ids: string[] }) => ({ items: ids.filter((id) => server.data.has(id)).map((id) => ({ id, updatedAt: 0, data: server.data.get(id) })) }) },
      put: { mutate: async () => ({ stored: true, dropped: false }) },
      remove: { mutate: async () => ({ removed: true }) },
    },
  }),
}));
const { isDirty, mergeThreads, pullChanges, threadHash } = await import('../components/workspace/chat-sync');
const { sanitizeThreads } = await import('../components/workspace/store');

const t = (id: string, updatedAt: number, extra: Partial<Thread> = {}): Thread =>
  ({ id, title: id, createdAt: 0, updatedAt, mode: 'supervised', messages: [{ id: 'm', role: 'user', text: id, tools: [], proposals: [] }], ...extra });
const acked = (x: Thread): Thread => ({ ...x, syncedHash: threadHash(x) });

beforeEach(() => { server.list = []; server.data.clear(); });

describe('chat sync', () => {
  it('detects changes against the acknowledged hash (the marker itself excluded)', () => {
    const a = acked(t('a', 1));
    expect(isDirty(a)).toBe(false);
    expect(isDirty({ ...a, projectId: 'p1' })).toBe(true);
    expect(isDirty(t('a', 1))).toBe(true);
  });

  it('fetches newer / missing server copies, pushes never-sent and newer local ones', async () => {
    server.list = [{ id: 'remote', updatedAt: 5 }, { id: 'old', updatedAt: 9 }, { id: 'mine', updatedAt: 1 }];
    server.data.set('remote', t('remote', 5, { projectId: 'p1' }));
    server.data.set('old', t('old', 9));
    const r = await pullChanges([acked(t('old', 2)), t('mine', 3), t('fresh', 4)], sanitizeThreads);
    expect(r!.upserts.map((x) => [x.id, x.projectId ?? null, isDirty(x)])).toEqual([['remote', 'p1', false], ['old', null, false]]);
    expect(r!.push.map((x) => x.id).sort()).toEqual(['fresh', 'mine']);
    expect(r!.removed).toEqual([]);
  });

  it('removes only acknowledged, unchanged copies the server no longer has', async () => {
    server.list = [{ id: 'keep', updatedAt: 1 }];
    const gone = acked(t('gone', 5));
    const edited = { ...acked(t('edited', 5)), title: 'changed here' };
    const r = await pullChanges([acked(t('keep', 1)), gone, edited], sanitizeThreads);
    expect(r!.removed).toEqual(['gone']);
    expect(r!.push.map((x) => x.id)).toEqual(['edited']);
  });

  it('merge: newer wins, a streaming local answer is never replaced, removed ones go', () => {
    const streaming = t('s', 1, { messages: [{ id: 'm', role: 'assistant', text: '…', tools: [], proposals: [], streaming: true }] });
    const out = mergeThreads([t('a', 5), t('b', 2), streaming], [t('a', 4, { title: 'older' }), t('b', 3, { title: 'newer' }), t('s', 9), t('n', 1)], ['x']);
    expect(out.map((x) => [x.id, x.title])).toEqual([['a', 'a'], ['b', 'newer'], ['s', 's'], ['n', 'n']]);
  });
});
