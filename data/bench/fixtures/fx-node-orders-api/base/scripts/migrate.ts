// Usage: node scripts/migrate.ts up | down [N] | status      (DATABASE_PATH, default .data/dev.sqlite)
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { openDatabase } from '../src/sql/database.ts';
import { appliedMigrations, loadMigrations, migrateDown, migrateUp } from '../src/sql/migrator.ts';

const [cmd = 'status', arg] = process.argv.slice(2);
const path = process.env.DATABASE_PATH ?? '.data/dev.sqlite';
if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
const db = openDatabase(path);
const migrations = await loadMigrations();
try {
  if (cmd === 'up') {
    for (const n of migrateUp(db, migrations)) console.log(`up    ${n}`);
  } else if (cmd === 'down') {
    const n = arg === undefined ? 1 : Number(arg);
    if (!Number.isInteger(n) || n < 1) throw new Error(`down: N must be a positive integer, got ${arg}`);
    for (const name of migrateDown(db, migrations, n)) console.log(`down  ${name}`);
  } else if (cmd === 'status') {
    const applied = new Set(appliedMigrations(db));
    for (const m of migrations) console.log(`${applied.has(m.name) ? '[x]' : '[ ]'} ${m.name}`);
  } else {
    throw new Error(`unknown command ${cmd} (up | down [N] | status)`);
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  db.close();
}
