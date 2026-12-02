import { DatabaseSync } from 'node:sqlite';

export type Sql = DatabaseSync;

/** Opens the sqlite store (node:sqlite). `:memory:` for tests; a file path (DATABASE_PATH) in dev/prod. */
export function openDatabase(path = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}
