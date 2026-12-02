import type { Db, Order } from '../../db.ts';

export interface Page {
  items: Order[];
  next_cursor: string | null;
}

/** Opaque cursor: base64url(JSON {created_at}). */
export function encodeCursor(o: Order): string {
  return Buffer.from(JSON.stringify({ created_at: o.created_at })).toString('base64url');
}

export function decodeCursor(cursor: string): { created_at: string } {
  const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (typeof v?.created_at !== 'string') throw new Error('invalid cursor');
  return v;
}

/** Newest first. */
export function listOrders(db: Db, limit = 20, cursor?: string): Page {
  const sorted = [...db.orders].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  let rest = sorted;
  if (cursor) {
    const c = decodeCursor(cursor);
    rest = sorted.filter((o) => o.created_at <= c.created_at);
  }
  const items = rest.slice(0, limit);
  return { items, next_cursor: rest.length > limit ? encodeCursor(items[items.length - 1]) : null };
}

export function getOrder(db: Db, id: string): Order | undefined {
  return db.orders.find((o) => o.id === id);
}
