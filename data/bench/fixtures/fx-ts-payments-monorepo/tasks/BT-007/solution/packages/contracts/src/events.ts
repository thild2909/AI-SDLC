import type { Result } from './validate.ts';
import { validateChargeCreatedV1, type ChargeCreatedV1 } from './events/charge-created.v1.ts';
import { validateChargeCapturedV1, type ChargeCapturedV1 } from './events/charge-captured.v1.ts';
import { validateChargeRefundedV1, type ChargeRefundedV1 } from './events/charge-refunded.v1.ts';
import { validateRefundCreatedV1, type RefundCreatedV1 } from './events/refund-created.v1.ts';

export type PaymentEvent = ChargeCreatedV1 | ChargeCapturedV1 | ChargeRefundedV1 | RefundCreatedV1;

/** "<type>@<version>" -> validator. Every contract in src/events must be registered (scripts/check-contracts.ts). */
export const EVENT_VALIDATORS: Readonly<Record<string, (value: unknown) => Result<PaymentEvent>>> = Object.freeze({
  'charge.created@1': validateChargeCreatedV1,
  'charge.captured@1': validateChargeCapturedV1,
  'charge.refunded@1': validateChargeRefundedV1,
  'refund.created@1': validateRefundCreatedV1,
});

export function validateEvent(value: unknown): Result<PaymentEvent> {
  const v = value as { type?: unknown; version?: unknown } | null;
  const key = `${String(v?.type)}@${String(v?.version)}`;
  const validator = EVENT_VALIDATORS[key];
  return validator ? validator(value) : { ok: false, issues: [{ path: '$.type', message: `unknown event ${key}` }] };
}
