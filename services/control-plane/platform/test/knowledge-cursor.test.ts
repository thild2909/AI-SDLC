/** Stage-gate cursor persistence (knowledge.projection_cursors, migration 0053) without a database. */
import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import { MemoryStageGateCursor, PgStageGateCursor } from '../src/knowledge/stage-gate.js';

type Row = { last_seq: string; last_event_id: string | null; projected: string; last_error: string | null; updated_at: string };
function fakeDb(rows: Map<string, Row>, missingTable = false): Db {
  const tx = {
    query: async (sql: string, p: unknown[]) => {
      if (missingTable) throw Object.assign(new Error('relation "knowledge.projection_cursors" does not exist'), { code: '42P01' });
      const t = String(p[0]);
      if (sql.startsWith('SELECT')) return { rows: rows.has(t) ? [rows.get(t)] : [] };
      const prev = rows.get(t);
      rows.set(t, { last_seq: String(Math.max(Number(p[1]), Number(prev?.last_seq ?? 0))), last_event_id: (p[2] as string | null) ?? prev?.last_event_id ?? null,
        projected: String(p[3]), last_error: p[4] as string | null, updated_at: new Date().toISOString() });
      return { rows: [] };
    },
  };
  return { withTenant: async (_t: string, fn: (x: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as Db;
}

describe('PgStageGateCursor', () => {
  it('persists saves and restores them after a restart', async () => {
    const rows = new Map<string, Row>();
    const a = new PgStageGateCursor(fakeDb(rows), new MemoryStageGateCursor());
    expect((await a.get('t1')).lastSeq).toBe(0);
    await a.save('t1', { lastSeq: 42, lastEventId: 'ev_42', projectedDelta: 3, lastError: null });
    expect(rows.get('t1')).toMatchObject({ last_seq: '42', last_event_id: 'ev_42', projected: '3' });
    const b = new PgStageGateCursor(fakeDb(rows), new MemoryStageGateCursor()); // "restart"
    expect(await b.get('t1')).toMatchObject({ lastSeq: 42, lastEventId: 'ev_42', projected: 3 });
  });

  it('degrades to the in-memory cursor when migration 0053 is not applied', async () => {
    const warns: string[] = [];
    const c = new PgStageGateCursor(fakeDb(new Map(), true), new MemoryStageGateCursor(), { warn: (m: unknown) => { warns.push(String(m)); } } as never);
    await c.save('t1', { lastSeq: 5, lastEventId: null, projectedDelta: 1, lastError: null });
    expect((await c.get('t1')).lastSeq).toBe(5);
    expect(warns).toHaveLength(1);
  });
});
