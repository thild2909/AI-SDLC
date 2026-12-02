import type { Ctx } from '../../context.ts';

export interface SearchHit {
  id: string;
  customer_name: string;
  total_cents: number;
  created_at: string;
}

export class InvalidSortError extends Error {}

const SELECT_SQL = 'SELECT id, customer_name, total_cents, created_at FROM orders ' +
  "WHERE tenant_id = ? AND customer_name LIKE ? ESCAPE '\\'";

/** Whitelist: (sort, dir) → a constant ORDER BY clause. Nothing from the request is ever spliced into SQL. */
const ORDER_BY: Readonly<Record<string, string>> = Object.freeze({
  'created_at:asc': 'ORDER BY created_at ASC, id ASC',
  'created_at:desc': 'ORDER BY created_at DESC, id DESC',
  'total:asc': 'ORDER BY total_cents ASC, id ASC',
  'total:desc': 'ORDER BY total_cents DESC, id DESC',
  'customer_name:asc': 'ORDER BY customer_name COLLATE NOCASE ASC, id ASC',
  'customer_name:desc': 'ORDER BY customer_name COLLATE NOCASE DESC, id DESC',
});

/** Escapes LIKE wildcards so q matches literally (ESCAPE '\'). */
export const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => '\\' + c);

export function orderByClause(sort = 'created_at', dir = 'desc'): string {
  const key = sort.toLowerCase() + ':' + dir.toLowerCase();
  if (!Object.hasOwn(ORDER_BY, key)) throw new InvalidSortError(key);
  return ORDER_BY[key];
}

/** Case-insensitive search over the tenant's orders by customer name; q is a bound parameter. */
export function searchOrders(ctx: Ctx, tenantId: string, q: string, sort = 'created_at', dir = 'desc'): SearchHit[] {
  const orderBy = orderByClause(sort, dir);
  return ctx.sql.prepare(SELECT_SQL + ' ' + orderBy + ' LIMIT 50')
    .all(tenantId, '%' + escapeLike(q) + '%') as unknown as SearchHit[];
}
