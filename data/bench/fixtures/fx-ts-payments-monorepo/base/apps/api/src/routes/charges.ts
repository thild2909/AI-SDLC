import { isCurrency } from '../../../../packages/money/src/index.ts';
import { tx } from '../../../../packages/db/src/index.ts';
import type { Ctx } from '../ctx.ts';
import { json, problem, type Route } from '../http.ts';
import { enqueue } from '../outbox.ts';

export interface ChargeRow {
  id: string;
  merchant_id: string;
  amount_minor: number;
  currency: string;
  status: 'captured' | 'refunded';
  captured_minor: number;
  refunded_minor: number;
  created_at: string;
}

export const chargeView = (c: ChargeRow) => ({
  id: c.id,
  amount_minor: c.amount_minor,
  currency: c.currency,
  status: c.status,
  refunded_minor: c.refunded_minor,
  created_at: c.created_at,
});

export function findCharge(ctx: Ctx, merchantId: string, id: string): ChargeRow | undefined {
  return ctx.db.prepare('SELECT * FROM charges WHERE id = ? AND merchant_id = ?').get(id, merchantId) as ChargeRow | undefined;
}

const iso = (ms: number) => new Date(ms).toISOString();

export const chargeRoutes: Route[] = [
  {
    method: 'POST',
    pattern: /^\/v1\/charges$/,
    handler({ ctx, req, merchantId }) {
      const b = (req.body ?? {}) as { amount_minor?: unknown; currency?: unknown };
      if (typeof b.amount_minor !== 'number' || !Number.isSafeInteger(b.amount_minor) || b.amount_minor <= 0)
        return problem(422, 'VALIDATION_FAILED', 'amount_minor must be a positive integer');
      if (!isCurrency(b.currency)) return problem(422, 'VALIDATION_FAILED', 'currency must be a supported ISO-4217 code');
      const amount = b.amount_minor;
      const currency = b.currency;
      const row: ChargeRow = {
        id: ctx.id('ch'), merchant_id: merchantId, amount_minor: amount, currency, status: 'captured',
        captured_minor: amount, refunded_minor: 0, created_at: iso(ctx.now()),
      };
      tx(ctx.db, () => {
        ctx.db
          .prepare('INSERT INTO charges (id, merchant_id, amount_minor, currency, status, captured_minor, refunded_minor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(row.id, row.merchant_id, row.amount_minor, row.currency, row.status, row.captured_minor, row.refunded_minor, row.created_at);
        const base = { charge_id: row.id, merchant_id: merchantId, amount_minor: amount, currency, occurred_at: row.created_at };
        enqueue(ctx, { type: 'charge.created', version: 1, event_id: ctx.id('evt'), ...base });
        enqueue(ctx, { type: 'charge.captured', version: 1, event_id: ctx.id('evt'), ...base });
      });
      return json(201, chargeView(row));
    },
  },
  {
    method: 'GET',
    pattern: /^\/v1\/charges$/,
    handler({ ctx, merchantId }) {
      const rows = ctx.db.prepare('SELECT * FROM charges WHERE merchant_id = ? ORDER BY created_at, id').all(merchantId) as unknown as ChargeRow[];
      return json(200, { items: rows.map(chargeView) });
    },
  },
  {
    method: 'GET',
    pattern: /^\/v1\/charges\/(?<id>[\w-]+)$/,
    handler({ ctx, merchantId, params }) {
      const c = findCharge(ctx, merchantId, params.id);
      return c ? json(200, chargeView(c)) : problem(404, 'CHARGE_NOT_FOUND', 'charge not found');
    },
  },
  {
    // Full refund of the captured amount.
    method: 'POST',
    pattern: /^\/v1\/charges\/(?<id>[\w-]+)\/refund$/,
    async handler({ ctx, merchantId, params }) {
      const c = findCharge(ctx, merchantId, params.id);
      if (!c) return problem(404, 'CHARGE_NOT_FOUND', 'charge not found');
      if (c.refunded_minor > 0) return problem(409, 'ALREADY_REFUNDED', 'charge already refunded');
      if ((await ctx.risk.assess({ charge_id: c.id, amount_minor: c.captured_minor, kind: 'refund' })) === 'deny')
        return problem(403, 'RISK_DENIED', 'refund denied by risk checks');
      const ok = tx(ctx.db, () => {
        // re-check inside the transaction: another request may have refunded while we awaited the risk check
        const r = ctx.db
          .prepare("UPDATE charges SET refunded_minor = captured_minor, status = 'refunded' WHERE id = ? AND refunded_minor = 0")
          .run(c.id);
        if (r.changes !== 1) return false;
        enqueue(ctx, {
          type: 'charge.refunded', version: 1, event_id: ctx.id('evt'), charge_id: c.id, merchant_id: merchantId,
          amount_minor: c.captured_minor, currency: c.currency, occurred_at: iso(ctx.now()),
        });
        return true;
      });
      if (!ok) return problem(409, 'ALREADY_REFUNDED', 'charge already refunded');
      return json(200, chargeView(findCharge(ctx, merchantId, c.id)!));
    },
  },
];
