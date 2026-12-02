/**
 * Append-only audit trail (migration 0058) + audit exporter on the real Postgres through the aeip_app role:
 * UPDATE/DELETE on the event log and uncontrolled chain-head moves are refused by the database; sealed segments are
 * exported, verified, and tampering with an exported object is detected.
 */
import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Db } from '../src/db/db.js';
import { ManualClock } from '../src/common/util.js';
import { PgEventStore } from '../src/events/event-store.js';
import { AuditExporter, InMemoryAuditObjectStore } from '../src/events/audit-export.js';
import { DB_URL } from './app-harness.js';
import { uniqueTenant } from './helpers.js';

async function migrated(): Promise<boolean> {
  const c = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2000 });
  try { await c.connect(); return (await c.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0058_audit_append_only.sql'`)).rowCount === 1; } catch { return false; } finally { await c.end().catch(() => undefined); }
}
const up = await migrated();

describe.skipIf(!up)('append-only audit trail + exporter (Postgres, 0058)', () => {
  const db = new Db(DB_URL, 'aeip_app', 4);
  const clock = new ManualClock(new Date('2026-03-01T00:00:00.000Z'));
  const events = new PgEventStore(db, clock);
  afterAll(async () => { await db.close(); });

  it('the app role cannot UPDATE / DELETE / TRUNCATE the event log', async () => {
    const A = uniqueTenant('aud');
    await events.append({ tenantId: A, eventType: 'work.created', actor: 'u', payload: { a: 1 } });
    await expect(db.withTenant(A, (tx) => tx.query(`UPDATE events.event_log SET payload = '{}'::jsonb`))).rejects.toMatchObject({ code: '42501' });
    await expect(db.withTenant(A, (tx) => tx.query('DELETE FROM events.event_log'))).rejects.toMatchObject({ code: '42501' });
    await expect(db.withTenant(A, (tx) => tx.query('TRUNCATE events.event_log'))).rejects.toMatchObject({ code: '42501' });
    // owner role too (trigger), unless in explicit maintenance mode
    await expect(db.system((tx) => tx.query(`UPDATE events.event_log SET actor = 'x' WHERE tenant_id = $1`, [A]))).rejects.toMatchObject({ code: '42501' });
    expect((await events.verifyChain(A)).ok).toBe(true);
  });

  it('chain head only advances to the appended event; no rewind, no delete', async () => {
    const A = uniqueTenant('aud');
    await events.append({ tenantId: A, eventType: 'work.created', actor: 'u', payload: { a: 1 } });
    await events.append({ tenantId: A, eventType: 'work.updated', actor: 'u', payload: { a: 2 } });
    await expect(db.withTenant(A, (tx) => tx.query(`UPDATE events.chain_heads SET last_hash = repeat('0', 64), entry_count = 0, last_seq = 0`))).rejects.toMatchObject({ code: '42501' });
    await expect(db.withTenant(A, (tx) => tx.query(`UPDATE events.chain_heads SET entry_count = entry_count + 1, last_seq = last_seq + 1`))).rejects.toMatchObject({ code: '42501' });
    await expect(db.withTenant(A, (tx) => tx.query('DELETE FROM events.chain_heads'))).rejects.toMatchObject({ code: '42501' });
    await expect(db.system((tx) => tx.query(`INSERT INTO events.chain_heads (tenant_id, last_hash, entry_count, last_seq) VALUES ($1, 'abc', 5, 5)`, [uniqueTenant('forge')]))).rejects.toMatchObject({ code: '42501' });
    expect((await events.verifyChain(A))).toMatchObject({ ok: true, checked: 2 });
  });

  it('exports sealed segments contiguously, verifies them and detects a tampered object', async () => {
    const A = uniqueTenant('aud');
    const store = new InMemoryAuditObjectStore();
    const x = new AuditExporter(db, store, { sealAfterSec: 60, maxEntries: 2 }, clock);
    for (let i = 0; i < 5; i++) await events.append({ tenantId: A, eventType: 'work.created', actor: 'u', payload: { i } });
    expect(await x.exportTenant(A)).toEqual([]); // nothing sealed yet
    clock.advance(61_000);
    const ex = await x.exportTenant(A);
    expect(ex.map((e) => e.entryCount)).toEqual([2, 2, 1]);
    expect(ex[1]!.firstPrevHash).toBe(ex[0]!.lastEntryHash);
    expect(ex[0]!.chainHeadHash).toBe(ex[2]!.lastEntryHash);
    expect(await x.exportTenant(A)).toEqual([]); // idempotent

    const ok = await x.verify(A);
    expect(ok).toMatchObject({ ok: true, checkedExports: 3, checkedEntries: 5 });
    const s = await x.summary(A);
    expect(s).toMatchObject({ pendingEntries: 0, lastVerifyStatus: 'ok' });

    // the ledger is immutable except for its verification columns
    await expect(db.withTenant(A, (tx) => tx.query(`UPDATE events.audit_exports SET content_sha256 = 'x'`))).rejects.toMatchObject({ code: '42501' });
    await expect(db.withTenant(A, (tx) => tx.query('DELETE FROM events.audit_exports'))).rejects.toMatchObject({ code: '42501' });

    const obj = store.objects.get(ex[1]!.objectKey)!;
    obj.bytes = new TextEncoder().encode(new TextDecoder().decode(obj.bytes).replace('"i":2', '"i":7'));
    const bad = await x.verify(A);
    expect(bad.ok).toBe(false);
    expect(bad.exports.find((e) => e.exportId === ex[1]!.exportId)).toMatchObject({ ok: false, reason: 'content_hash_mismatch' });
    expect((await x.summary(A)).lastVerifyStatus).toBe('failed');
  });
});
