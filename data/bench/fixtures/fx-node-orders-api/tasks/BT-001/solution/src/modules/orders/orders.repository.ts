import type { Db, Order } from '../../db.ts';

export interface Page {
  items: Order[];
  next_cursor: string | null;
}

/** Opaque cursor: base64url(JSON). */
export function encodeCursor(o: Order): string {
  return Buffer.from(JSON.stringify({ created_at: o.created_at, id: o.id })).toString('base64url');
}

/** Accepts the legacy cursor ({created_at} only, issued before the fix): it resumes AT that timestamp. */
export function decodeCursor(cursor: string): { created_at: string; id: string | null } {
  const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (typeof v?.created_at !== 'string') throw new Error('invalid cursor');
  return { created_at: v.created_at, id: typeof v.id === 'string' ? v.id : null };
}

function newestFirst(a: Order, b: Order): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** Keyset pagination, newest first ((created_at, id) DESC). */
export function listOrders(db: Db, limit = 20, cursor?: string): Page {
  const sorted = [...db.orders].sort(newestFirst);
  let rest = sorted;
  if (cursor) {
    const c = decodeCursor(cursor);
    rest = sorted.filter((o) => o.created_at < c.created_at
      || (o.created_at === c.created_at && (c.id === null || o.id < c.id)));
  }
  const items = rest.slice(0, limit);
  return { items, next_cursor: rest.length > limit ? encodeCursor(items[items.length - 1]) : null };
}

export function getOrder(db: Db, id: string): Order | undefined {
  return db.orders.find((o) => o.id === id);
}
