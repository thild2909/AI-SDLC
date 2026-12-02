import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/sql/database.ts';
import { appliedMigrations, loadMigrations, migrateDown, migrateUp } from '../../src/sql/migrator.ts';

const tables = (db: ReturnType<typeof openDatabase>) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((r) => r.name);

test('migrations go up, down and up again', async () => {
  const db = openDatabase();
  const ms = await loadMigrations();
  assert.ok(ms.length >= 1);
  assert.deepEqual(migrateUp(db, ms), ms.map((m) => m.name));
  assert.ok(tables(db).includes('orders'));
  assert.deepEqual(migrateUp(db, ms), []);
  migrateDown(db, ms, ms.length);
  assert.deepEqual(appliedMigrations(db), []);
  assert.deepEqual(tables(db), ['schema_migrations']);
  migrateUp(db, ms);
  assert.equal(appliedMigrations(db).length, ms.length);
});
