import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** Per-process dependencies handed to every request: the sqlite store, a clock and an id generator. */
export interface Ctx {
  sql: DatabaseSync;
  now: () => Date;
  newId: () => string;
}

export function createContext(sql: DatabaseSync, overrides: Partial<Omit<Ctx, 'sql'>> = {}): Ctx {
  return { sql, now: overrides.now ?? (() => new Date()), newId: overrides.newId ?? (() => `ord_${randomUUID()}`) };
}
