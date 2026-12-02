import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { openDatabase } from '../sql/database.ts';

/** What repositories depend on: run a query and get rows, or execute a write. */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: SQLInputValue[]): T[];
  execute(sql: string, params?: SQLInputValue[]): { changes: number };
}

export function createQueryable(db: DatabaseSync): Queryable {
  return {
    query: <T>(sql: string, params: SQLInputValue[] = []) => db.prepare(sql).all(...params) as unknown as T[],
    execute: (sql: string, params: SQLInputValue[] = []) => ({ changes: Number(db.prepare(sql).run(...params).changes) }),
  };
}

let current: Queryable = createQueryable(openDatabase(process.env.DATABASE_PATH ?? ':memory:'));

/** The process-wide connection "pool" (one sqlite connection). Tests rebind it to a fresh in-memory db. */
export const pool: Queryable = {
  query: (sql, params) => current.query(sql, params),
  execute: (sql, params) => current.execute(sql, params),
};

export function bindPool(db: DatabaseSync): void {
  current = createQueryable(db);
}
