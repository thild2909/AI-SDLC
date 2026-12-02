import type { Db, Order } from '../../db.ts';

/** Cancels a pending or paid order. Shipped / already cancelled orders cannot be cancelled. */
export function cancelOrder(db: Db, id: string): Order | 'not_found' | 'not_cancellable' {
  const o = db.orders.find((x) => x.id === id);
  if (!o) return 'not_found';
  if (o.status === 'shipped' || o.status === 'cancelled') return 'not_cancellable';
  o.status = 'cancelled';
  return o;
}
