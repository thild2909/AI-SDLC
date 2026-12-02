// Emitted when a charge is created (amount_minor = authorised amount).
// FROZEN once published: never change a released version, add charge-created.v2.ts instead (ADR-0004).
import { check, currency, integer, isoDateTime, literal, object, string, type Result } from '../validate.ts';

export const CHARGE_CREATED_V1 = { type: 'charge.created', version: 1 } as const;

export interface ChargeCreatedV1 {
  type: 'charge.created';
  version: 1;
  event_id: string;
  charge_id: string;
  merchant_id: string;
  amount_minor: number;
  currency: string;
  occurred_at: string;
}

export const chargeCreatedV1Schema = object<ChargeCreatedV1>({
  type: literal('charge.created'),
  version: literal(1),
  event_id: string({ min: 1 }),
  charge_id: string({ min: 1 }),
  merchant_id: string({ min: 1 }),
  amount_minor: integer({ min: 1 }),
  currency: currency(),
  occurred_at: isoDateTime(),
});

export function validateChargeCreatedV1(value: unknown): Result<ChargeCreatedV1> {
  return check(chargeCreatedV1Schema, value);
}
