// Emitted for every (partial or full) refund. amount_minor = this refund's amount.
// FROZEN once published: never change a released version, add refund-created.v2.ts instead (ADR-0004).
import { check, currency, integer, isoDateTime, literal, object, string, type Result } from '../validate.ts';

export const REFUND_CREATED_V1 = { type: 'refund.created', version: 1 } as const;

export interface RefundCreatedV1 {
  type: 'refund.created';
  version: 1;
  event_id: string;
  refund_id: string;
  charge_id: string;
  merchant_id: string;
  amount_minor: number;
  currency: string;
  reason: string;
  occurred_at: string;
}

export const refundCreatedV1Schema = object<RefundCreatedV1>({
  type: literal('refund.created'),
  version: literal(1),
  event_id: string({ min: 1 }),
  refund_id: string({ min: 1 }),
  charge_id: string({ min: 1 }),
  merchant_id: string({ min: 1 }),
  amount_minor: integer({ min: 1 }),
  currency: currency(),
  reason: string({ max: 500 }),
  occurred_at: isoDateTime(),
});

export function validateRefundCreatedV1(value: unknown): Result<RefundCreatedV1> {
  return check(refundCreatedV1Schema, value);
}
