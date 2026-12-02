import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listMigrations, migrate, openDb, tableNames, tx } from '../src/index.ts';

test('openDb applies every migration exactly once', () => {
  const db = openDb();
  assert.deepEqual(migrate(db), []);
  const applied = (db.prepare('SELECT name FROM schema_migrations ORDER BY name').all() as { name: string }[]).map((r) => r.name);
  assert.deepEqual(applied, listMigrations());
  for (const t of ['charges', 'outbox', 'ledger_entries', 'processed_events', 'settlement_reports']) assert.ok(tableNames(db).includes(t), t);
});

test('tx rolls back on error', () => {
  const db = openDb();
  assert.throws(() => tx(db, () => {
    db.prepare("INSERT INTO processed_events (event_id, processed_at) VALUES ('e1', 0)").run();
    throw new Error('boom');
  }));
  assert.equal((db.prepare('SELECT count(*) AS n FROM processed_events').get() as { n: number }).n, 0);
});
