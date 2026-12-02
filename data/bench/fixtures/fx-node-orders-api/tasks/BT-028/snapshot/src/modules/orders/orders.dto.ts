import type { Order, OrderStatus } from '../../db.ts';

/** Public representation of an order. Money is a decimal string to avoid float rounding in clients. */
export interface OrderDto {
  id: string;
  customer_id: string;
  total: string;
  currency: 'EUR';
  status: OrderStatus;
  created_at: string;
}

export const toDto = (o: Order): OrderDto => ({
  id: o.id,
  customer_id: o.customer_id,
  total: (o.total_cents / 100).toFixed(2),
  currency: 'EUR',
  status: o.status,
  created_at: o.created_at,
});
