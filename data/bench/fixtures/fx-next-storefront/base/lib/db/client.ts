import { DatabaseSync } from 'node:sqlite';
import { migrate } from './schema.ts';
import { seed } from './seed.ts';

let db: DatabaseSync | null = null;

/** The process-wide database: `STOREFRONT_DB` (a file path) or in-memory; migrated + seeded on first use. */
export function getDb(): DatabaseSync {
  if (!db) {
    db = new DatabaseSync(process.env.STOREFRONT_DB || ':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db);
    seed(db);
  }
  return db;
}

/** Close the current connection; the next getDb() reopens (a fresh in-memory db, or the same file). */
export function resetDb(path?: string): DatabaseSync {
  db?.close();
  db = null;
  if (path !== undefined) process.env.STOREFRONT_DB = path;
  return getDb();
}
