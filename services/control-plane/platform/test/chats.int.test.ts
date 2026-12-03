/**
 * Workspace conversations against the real Postgres (migration 0065): private per owner, last write wins, a
 * conversation of a missing / deleting project is dropped, and the project purge removes the project's conversations.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../src/db/db.js';
import { ChatThreadService, CHAT_MAX_BYTES } from '../src/work/chats.service.js';
import { DB_URL, dbAvailable } from './app-harness.js';
import { uniqueTenant } from './helpers.js';

const up = await dbAvailable() && await (async () => {
  const db = new Db(DB_URL, 'aeip_app', 1);
  try { return (await db.pool.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0065_chat_threads.sql'`)).rowCount === 1; } catch { return false; } finally { await db.close(); }
})();

describe.skipIf(!up)('chat threads (Postgres, 0065)', () => {
  let db: Db; let svc: ChatThreadService;
  const A = uniqueTenant('cha'); const B = uniqueTenant('chb');
  const P = `prj_${A}`;
  const chat = (id: string, updatedAt: number, projectId: string | null = null, text = 'hi') =>
    ({ id, title: `t ${id}`, projectId, createdAt: 1_000, updatedAt, data: { id, messages: [{ id: 'm', role: 'user', text }] } });
  beforeAll(async () => {
    db = new Db(DB_URL, 'aeip_app', 3);
    svc = new ChatThreadService(db);
    await db.withTenant(A, async (tx) => {
      await tx.query('INSERT INTO core.tenants (tenant_id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [A]);
      await tx.query('INSERT INTO core.projects (project_id, tenant_id, name) VALUES ($1, $2, $3)', [P, A, 'Finance']);
    });
  });
  afterAll(async () => { await db.close(); });

  it('stores per owner, private to the owner and the tenant', async () => {
    expect(await svc.put(A, 'human:ann', chat('c1', 2_000, P))).toEqual({ stored: true, dropped: false });
    await svc.put(A, 'human:bob', chat('c1', 2_000));
    const ann = await svc.list(A, 'human:ann', 50);
    expect(ann).toEqual([{ id: 'c1', title: 't c1', projectId: P, createdAt: 1_000, updatedAt: 2_000 }]);
    expect((await svc.get(A, 'human:ann', ['c1']))[0]!.data).toMatchObject({ messages: [{ text: 'hi' }] });
    expect((await svc.get(A, 'human:bob', ['c1']))[0]!.data).toMatchObject({ id: 'c1' });
    expect(await svc.list(B, 'human:ann', 50)).toEqual([]);
  });

  it('last write wins on updatedAt; an equal timestamp still updates (project moved)', async () => {
    expect((await svc.put(A, 'human:ann', chat('c1', 1_500, P, 'old'))).stored).toBe(false);
    expect((await svc.get(A, 'human:ann', ['c1']))[0]!.data).toMatchObject({ messages: [{ text: 'hi' }] });
    expect((await svc.put(A, 'human:ann', chat('c1', 2_000, null))).stored).toBe(true);
    expect((await svc.list(A, 'human:ann', 50))[0]!.projectId).toBeNull();
    await svc.put(A, 'human:ann', chat('c1', 3_000, P));
  });

  it('drops a conversation whose project does not exist, and rejects oversized ones', async () => {
    await svc.put(A, 'human:ann', chat('c2', 2_000));
    expect(await svc.put(A, 'human:ann', chat('c2', 2_500, 'prj_missing'))).toEqual({ stored: false, dropped: true });
    expect((await svc.list(A, 'human:ann', 50)).map((c) => c.id)).toEqual(['c1']);
    await expect(svc.put(A, 'human:ann', { ...chat('big', 1), data: 'x'.repeat(CHAT_MAX_BYTES + 1) })).rejects.toThrow(/too large/);
  });

  it('removes; the project purge deletes the project conversations of every owner', async () => {
    await svc.put(A, 'human:ann', chat('c3', 4_000));
    expect(await svc.remove(A, 'human:ann', 'c3')).toEqual({ removed: true });
    expect(await svc.remove(A, 'human:ann', 'c3')).toEqual({ removed: false });
    await db.withTenant(A, (tx) => tx.query('SELECT core.purge_project($1, $2)', [A, P]));
    expect(await svc.list(A, 'human:ann', 50)).toEqual([]);
    expect(await svc.list(A, 'human:bob', 50)).toHaveLength(1); // bob's c1 had no project
  });
});
