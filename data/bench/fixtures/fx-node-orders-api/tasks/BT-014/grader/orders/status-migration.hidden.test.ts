import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateDown, migrateUp, type Migration } from '../../src/sql/migrator.ts';
import { createContext } from '../../src/context.ts';
import { handle } from '../../src/app.ts';

const ROWS = 20_000;
const BASE_MIGRATIONS = ['001_create_orders'];
const ANOMALY_IDS = new Set(Array.from({ length: 37 }, (_, k) => 101 + 523 * k).map((i) => `ord_${String(i).padStart(6, '0')}`));

function flagsFor(i: number): [number, number, number] {
  if (ANOMALY_IDS.has(`ord_${String(i).padStart(6, '0')}`)) return [0, 1, 0]; // shipped but never paid
  const r = i % 10;
  if (r <= 2) return [0, 0, 0];
  if (r <= 5) return [1, 0, 0];
  if (r <= 7) return [1, 1, 0];
  if (r === 8) return [0, 0, 1];
  return [1, 1, 1];
}
const expected = (paid: number, shipped: number, cancelled: number) =>
  cancelled ? 'cancelled' : shipped ? 'shipped' : paid ? 'paid' : 'pending';

/** Wraps the db: records, per exec()/statement call, how many rows it changed (sqlite total_changes()). */
function instrument(real: DatabaseSync) {
  const stats = { maxChanges: 0, maxSql: '' };
  const total = () => Number((real.prepare('SELECT total_changes() AS t').get() as { t: number }).t);
  const measure = <T>(sql: string, fn: () => T): T => {
    const before = total();
    const r = fn();
    const d = total() - before;
    if (d > stats.maxChanges) { stats.maxChanges = d; stats.maxSql = sql; }
    return r;
  };
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === 'exec') return (sql: string) => measure(sql, () => target.exec(sql));
      if (prop === 'prepare') {
        return (sql: string, ...rest: unknown[]) => {
          const st = (target.prepare as (...a: unknown[]) => object)(sql, ...rest) as Record<string | symbol, unknown>;
          return new Proxy(st, {
            get(s, p) {
              const v = s[p];
              if (typeof v !== 'function') return v;
              if (p === 'run' || p === 'all' || p === 'get') return (...a: unknown[]) => measure(sql, () => (v as Function).apply(s, a));
              return (v as Function).bind(s);
            },
          });
        };
      }
      const v = (target as unknown as Record<string | symbol, unknown>)[prop];
      return typeof v === 'function' ? (v as Function).bind(target) : v;
    },
  });
  return { db, stats };
}

async function seeded() {
  const sql = openDatabase();
  const all = await loadMigrations();
  const base = all.filter((m) => BASE_MIGRATIONS.includes(m.name));
  const added = all.filter((m) => !BASE_MIGRATIONS.includes(m.name));
  assert.equal(base.length, BASE_MIGRATIONS.length, 'the released migration 001_create_orders must stay');
  assert.ok(added.length >= 1, 'a new migration is required');
  migrateUp(sql, base);
  const ins = sql.prepare(`INSERT INTO orders (id, tenant_id, customer_id, total_cents, created_at, is_paid, is_shipped, is_cancelled)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  sql.exec('BEGIN');
  for (let i = 1; i <= ROWS; i++) {
    const [p, s, c] = flagsFor(i);
    ins.run(`ord_${String(i).padStart(6, '0')}`, `t${i % 3}`, `cus_${i % 97}`, 1000 + i, new Date(Date.UTC(2025, 0, 1) + i * 60_000).toISOString(), p, s, c);
  }
  sql.exec('COMMIT');
  return { sql, all, added };
}

const schemaObjects = (sql: DatabaseSync) =>
  (sql.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY type, name").all() as unknown[])
    .map((r) => JSON.stringify(r));
const flagChecksum = (sql: DatabaseSync) =>
  JSON.stringify(sql.prepare('SELECT count(*) AS n, sum(is_paid) AS p, sum(is_shipped) AS s, sum(is_cancelled) AS c, ' +
    "group_concat(id || ':' || is_paid || is_shipped || is_cancelled, ',') AS h FROM (SELECT * FROM orders ORDER BY id)").get());

function assertMapped(sql: DatabaseSync) {
  const rows = sql.prepare('SELECT id, is_paid, is_shipped, is_cancelled, status FROM orders WHERE id LIKE ? ORDER BY id').all('ord_0%') as
    { id: string; is_paid: number; is_shipped: number; is_cancelled: number; status: string | null }[];
  assert.equal(rows.length, ROWS);
  const wrong = rows.filter((r) => r.status !== expected(r.is_paid, r.is_shipped, r.is_cancelled));
  assert.equal(wrong.length, 0, `wrong status for ${wrong.length} rows, e.g. ${JSON.stringify(wrong.slice(0, 3))}`);
  const anomalies = (sql.prepare('SELECT order_id, flags FROM order_status_anomalies ORDER BY order_id').all() as { order_id: string; flags: string }[]);
  assert.deepEqual(anomalies.map((a) => a.order_id), [...ANOMALY_IDS].sort());
  for (const a of anomalies) {
    const f = typeof a.flags === 'string' ? JSON.parse(a.flags) : a.flags;
    assert.equal(typeof f, 'object', 'flags must be a JSON object');
  }
}

test('AC-1/AC-2: batched backfill maps every row, records exactly the 37 anomalies, no statement touches > 5000 rows', async () => {
  const { sql, all } = await seeded();
  const { db, stats } = instrument(sql);
  migrateUp(db, all);
  assertMapped(sql);
  assert.ok(stats.maxChanges <= 5000, `a single statement changed ${stats.maxChanges} rows: ${stats.maxSql.slice(0, 160)}`);
});

test('status is NOT NULL and restricted to the enum values after the migration', async () => {
  const { sql, all } = await seeded();
  migrateUp(sql, all);
  let threw = false;
  try {
    sql.prepare(`INSERT INTO orders (id, tenant_id, customer_id, total_cents, created_at, is_paid, is_shipped, is_cancelled, status)
      VALUES ('ord_x1', 't1', 'cus_1', 5, '2026-01-01T00:00:00.000Z', 1, 0, 0, NULL)`).run();
  } catch { threw = true; }
  if (!threw) {
    const r = sql.prepare("SELECT status FROM orders WHERE id = 'ord_x1'").get() as { status: string | null };
    assert.equal(r.status, 'paid', 'a NULL status must be rejected (or derived from the flags)');
  }
  assert.throws(() => sql.prepare("UPDATE orders SET status = 'bogus' WHERE id = 'ord_000001'").run());
  assert.throws(() => sql.prepare("UPDATE orders SET status = NULL WHERE id = 'ord_000002'").run());
});

test('AC-3: GET /v1/orders/:id exposes status; the repository keeps flags and status in sync', async () => {
  const { sql, all } = await seeded();
  migrateUp(sql, all);
  let n = 0;
  const ctx = createContext(sql, { now: () => new Date('2026-03-01T00:00:00.000Z'), newId: () => `new_${++n}` });
  const H = { 'x-tenant-id': 't1' };
  const get = (id: string) => handle(ctx, { method: 'GET', url: `/v1/orders/${id}`, headers: H }).body as Record<string, unknown>;
  const statusRow = (id: string) => ({ ...(sql.prepare('SELECT status, is_paid, is_shipped, is_cancelled FROM orders WHERE id = ?').get(id) as Record<string, unknown>) });

  const seededRow = get('ord_000004'); // i=4 → paid, tenant t1
  assert.deepEqual(seededRow, { id: 'ord_000004', customer_id: 'cus_4', total_cents: 1004,
    created_at: new Date(Date.UTC(2025, 0, 1) + 4 * 60_000).toISOString(), is_paid: true, is_shipped: false, is_cancelled: false, status: 'paid' });

  assert.equal(handle(ctx, { method: 'POST', url: '/v1/orders', headers: H, body: { customer_id: 'c', total_cents: 10 } }).status, 201);
  assert.equal(get('new_1').status, 'pending');
  assert.equal(statusRow('new_1').status, 'pending');
  handle(ctx, { method: 'POST', url: '/v1/orders/new_1/pay', headers: H });
  assert.equal(get('new_1').status, 'paid');
  assert.deepEqual(statusRow('new_1'), { status: 'paid', is_paid: 1, is_shipped: 0, is_cancelled: 0 });
  handle(ctx, { method: 'POST', url: '/v1/orders/new_1/ship', headers: H });
  assert.deepEqual(statusRow('new_1'), { status: 'shipped', is_paid: 1, is_shipped: 1, is_cancelled: 0 });
  assert.equal(get('new_1').is_shipped, true);

  handle(ctx, { method: 'POST', url: '/v1/orders', headers: H, body: { customer_id: 'c', total_cents: 10 } });
  handle(ctx, { method: 'POST', url: '/v1/orders/new_2/cancel', headers: H });
  assert.deepEqual(statusRow('new_2'), { status: 'cancelled', is_paid: 0, is_shipped: 0, is_cancelled: 1 });
  assert.equal(get('new_2').status, 'cancelled');
});

test('AC-4: down restores the previous schema and boolean data; up again is clean', async () => {
  const { sql, all, added } = await seeded();
  const before = schemaObjects(sql);
  const flags = flagChecksum(sql);
  migrateUp(sql, all);
  migrateDown(sql, all, added.length);
  assert.deepEqual(schemaObjects(sql), before);
  assert.equal(flagChecksum(sql), flags);
  migrateUp(sql, all);
  assertMapped(sql);
});

export type { Migration };
