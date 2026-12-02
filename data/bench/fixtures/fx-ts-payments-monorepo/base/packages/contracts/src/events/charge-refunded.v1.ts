// Emitted when a charge is fully refunded (amount_minor = refunded amount).
// FROZEN once published: never change a released version, add charge-refunded.v2.ts instead (ADR-0004).
import { check, currency, integer, isoDateTime, literal, object, string, type Result } from '../validate.ts';

export const CHARGE_REFUNDED_V1 = { type: 'charge.refunded', version: 1 } as const;

export interface ChargeRefundedV1 {
  type: 'charge.refunded';
  version: 1;
  event_id: string;
  charge_id: string;
  merchant_id: string;
  amount_minor: number;
  currency: string;
  occurred_at: string;
}

export const chargeRefundedV1Schema = object<ChargeRefundedV1>({
  type: literal('charge.refunded'),
  version: literal(1),
  event_id: string({ min: 1 }),
  charge_id: string({ min: 1 }),
  merchant_id: string({ min: 1 }),
  amount_minor: integer({ min: 1 }),
  currency: currency(),
  occurred_at: isoDateTime(),
});

export function validateChargeRefundedV1(value: unknown): Result<ChargeRefundedV1> {
  return check(chargeRefundedV1Schema, value);
}
