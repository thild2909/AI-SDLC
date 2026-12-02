// Emitted when funds are captured (amount_minor = captured amount).
// FROZEN once published: never change a released version, add charge-captured.v2.ts instead (ADR-0004).
import { check, currency, integer, isoDateTime, literal, object, string, type Result } from '../validate.ts';

export const CHARGE_CAPTURED_V1 = { type: 'charge.captured', version: 1 } as const;

export interface ChargeCapturedV1 {
  type: 'charge.captured';
  version: 1;
  event_id: string;
  charge_id: string;
  merchant_id: string;
  amount_minor: number;
  currency: string;
  occurred_at: string;
}

export const chargeCapturedV1Schema = object<ChargeCapturedV1>({
  type: literal('charge.captured'),
  version: literal(1),
  event_id: string({ min: 1 }),
  charge_id: string({ min: 1 }),
  merchant_id: string({ min: 1 }),
  amount_minor: integer({ min: 1 }),
  currency: currency(),
  occurred_at: isoDateTime(),
});

export function validateChargeCapturedV1(value: unknown): Result<ChargeCapturedV1> {
  return check(chargeCapturedV1Schema, value);
}
