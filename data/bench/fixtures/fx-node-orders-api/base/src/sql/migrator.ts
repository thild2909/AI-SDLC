import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';

/** A migration module (`migrations/NNN_name.ts`) exports `up(db)` and `down(db)`. */
export interface Migration {
  name: string;
  up: (db: DatabaseSync) => void;
  down: (db: DatabaseSync) => void;
}

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

export async function loadMigrations(dir: string = MIGRATIONS_DIR): Promise<Migration[]> {
  const files = readdirSync(dir).filter((f) => /^\d+_[\w-]+\.ts$/.test(f)).sort();
  const out: Migration[] = [];
  for (const f of files) {
    const m = await import(pathToFileURL(join(dir, f)).href);
    if (typeof m.up !== 'function' || typeof m.down !== 'function') throw new Error(`${f}: must export up() and down()`);
    out.push({ name: f.replace(/\.ts$/, ''), up: m.up, down: m.down });
  }
  return out;
}

function ensureTable(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
}

export function appliedMigrations(db: DatabaseSync): string[] {
  ensureTable(db);
  return (db.prepare('SELECT name FROM schema_migrations ORDER BY name').all() as { name: string }[]).map((r) => r.name);
}

function inTransaction(db: DatabaseSync, fn: () => void): void {
  db.exec('BEGIN');
  try {
    fn();
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Applies every pending migration in name order, each in its own transaction. Returns the applied names. */
export function migrateUp(db: DatabaseSync, migrations: Migration[]): string[] {
  const done = new Set(appliedMigrations(db));
  const ran: string[] = [];
  for (const m of migrations) {
    if (done.has(m.name)) continue;
    inTransaction(db, () => {
      m.up(db);
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(m.name, new Date().toISOString());
    });
    ran.push(m.name);
  }
  return ran;
}

/** Reverts the last `n` applied migrations (newest first). Returns the reverted names. */
export function migrateDown(db: DatabaseSync, migrations: Migration[], n = 1): string[] {
  const byName = new Map(migrations.map((m) => [m.name, m]));
  const reverted: string[] = [];
  for (const name of appliedMigrations(db).reverse().slice(0, n)) {
    const m = byName.get(name);
    if (!m) throw new Error(`applied migration ${name} has no module`);
    inTransaction(db, () => {
      m.down(db);
      db.prepare('DELETE FROM schema_migrations WHERE name = ?').run(name);
    });
    reverted.push(name);
  }
  return reverted;
}
