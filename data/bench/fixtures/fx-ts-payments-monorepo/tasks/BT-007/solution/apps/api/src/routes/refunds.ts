import { tx } from '../../../../packages/db/src/index.ts';
import type { Ctx } from '../ctx.ts';
import { json, problem, type Response, type Route } from '../http.ts';
import { enqueue } from '../outbox.ts';
import { findCharge, type ChargeRow } from './charges.ts';

export interface RefundRow {
  id: string;
  charge_id: string;
  merchant_id: string;
  amount_minor: number;
  currency: string;
  reason: string;
  created_at: string;
}

const refundView = (r: RefundRow) => ({
  id: r.id, charge_id: r.charge_id, amount_minor: r.amount_minor, currency: r.currency, reason: r.reason, created_at: r.created_at,
});

const exceeds = () => problem(422, 'REFUND_EXCEEDS_CAPTURED', 'the sum of refunds would exceed the captured amount');

/**
 * Creates a refund of `amount` on a charge. The capacity check runs again INSIDE the transaction (after the async
 * risk check) so interleaved requests cannot over-refund. Emits RefundCreatedV1, plus ChargeRefundedV1 when the
 * charge becomes fully refunded.
 */
export async function createRefund(ctx: Ctx, charge: ChargeRow, amount: number, reason: string): Promise<{ refund: RefundRow } | { error: Response }> {
  if (charge.refunded_minor + amount > charge.captured_minor) return { error: exceeds() };
  if ((await ctx.risk.assess({ charge_id: charge.id, amount_minor: amount, kind: 'refund' })) === 'deny')
    return { error: problem(403, 'RISK_DENIED', 'refund denied by risk checks') };
  return tx(ctx.db, () => {
    const upd = ctx.db
      .prepare(
        "UPDATE charges SET refunded_minor = refunded_minor + ?, status = CASE WHEN refunded_minor + ? = captured_minor THEN 'refunded' ELSE status END WHERE id = ? AND refunded_minor + ? <= captured_minor",
      )
      .run(amount, amount, charge.id, amount);
    if (upd.changes !== 1) return { error: exceeds() };
    const now = new Date(ctx.now()).toISOString();
    const refund: RefundRow = { id: ctx.id('re'), charge_id: charge.id, merchant_id: charge.merchant_id, amount_minor: amount, currency: charge.currency, reason, created_at: now };
    ctx.db
      .prepare('INSERT INTO refunds (id, charge_id, merchant_id, amount_minor, currency, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(refund.id, refund.charge_id, refund.merchant_id, refund.amount_minor, refund.currency, refund.reason, refund.created_at);
    enqueue(ctx, {
      type: 'refund.created', version: 1, event_id: ctx.id('evt'), refund_id: refund.id, charge_id: charge.id,
      merchant_id: charge.merchant_id, amount_minor: amount, currency: charge.currency, reason, occurred_at: now,
    });
    const after = ctx.db.prepare('SELECT refunded_minor, captured_minor FROM charges WHERE id = ?').get(charge.id) as { refunded_minor: number; captured_minor: number };
    if (after.refunded_minor === after.captured_minor)
      enqueue(ctx, {
        type: 'charge.refunded', version: 1, event_id: ctx.id('evt'), charge_id: charge.id, merchant_id: charge.merchant_id,
        amount_minor: after.captured_minor, currency: charge.currency, occurred_at: now,
      });
    return { refund };
  });
}

export const refundRoutes: Route[] = [
  {
    method: 'POST',
    pattern: /^\/v1\/charges\/(?<id>[\w-]+)\/refunds$/,
    async handler({ ctx, req, merchantId, params }) {
      const b = (req.body ?? {}) as { amount_minor?: unknown; reason?: unknown };
      if (typeof b.amount_minor !== 'number' || !Number.isSafeInteger(b.amount_minor) || b.amount_minor <= 0)
        return problem(422, 'VALIDATION_FAILED', 'amount_minor must be a positive integer');
      if (b.reason !== undefined && (typeof b.reason !== 'string' || b.reason.length > 500))
        return problem(422, 'VALIDATION_FAILED', 'reason must be a string of at most 500 characters');
      const charge = findCharge(ctx, merchantId, params.id);
      if (!charge) return problem(404, 'CHARGE_NOT_FOUND', 'charge not found');
      const out = await createRefund(ctx, charge, b.amount_minor, (b.reason as string | undefined) ?? '');
      return 'error' in out ? out.error : json(201, refundView(out.refund));
    },
  },
];
