export type OrderStatus = 'pending' | 'paid' | 'shipped' | 'cancelled';

export interface Order {
  id: string;
  customer_id: string;
  total_cents: number;
  created_at: string; // ISO-8601, UTC
  status: OrderStatus;
}

export interface Db {
  orders: Order[];
}

export function createDb(orders: Order[] = []): Db {
  return { orders: orders.map((o) => ({ ...o })) };
}

/** Deterministic seed: `n` orders, ids ord_0001.., timestamps one minute apart unless `sameTimestamp` repeats one. */
export function seedOrders(n: number, sameTimestampEvery = 0): Order[] {
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const out: Order[] = [];
  for (let i = 1; i <= n; i++) {
    const minute = sameTimestampEvery > 0 ? Math.floor((i - 1) / sameTimestampEvery) : i;
    out.push({
      id: `ord_${String(i).padStart(4, '0')}`,
      customer_id: `cus_${(i % 7) + 1}`,
      total_cents: 1000 + i * 13,
      created_at: new Date(start + minute * 60_000).toISOString(),
      status: 'paid',
    });
  }
  return out;
}
