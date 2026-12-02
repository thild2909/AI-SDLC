import type { Ctx } from '../../context.ts';
import { reserveStock } from '../inventory/inventory.client.ts';
import { insertOrder, type OrderRow } from './orders.repository.ts';

export interface CreateOrderInput {
  customer_id: string;
  total_cents: number;
}

export function parseCreateOrder(body: unknown): CreateOrderInput | null {
  const b = body as Partial<CreateOrderInput> | null;
  if (!b || typeof b.customer_id !== 'string' || !b.customer_id) return null;
  if (!Number.isInteger(b.total_cents) || (b.total_cents as number) <= 0) return null;
  return { customer_id: b.customer_id, total_cents: b.total_cents as number };
}

export async function createOrder(ctx: Ctx, tenantId: string, input: CreateOrderInput): Promise<OrderRow> {
  await reserveStock(tenantId, input.customer_id, input.total_cents);
  return insertOrder(ctx, {
    id: ctx.newId(),
    tenant_id: tenantId,
    customer_id: input.customer_id,
    total_cents: input.total_cents,
    created_at: ctx.now().toISOString(),
    status: 'pending',
  });
}
