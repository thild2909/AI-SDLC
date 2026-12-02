import type { Db } from '../../../packages/db/src/index.ts';

export const T0 = Date.parse('2026-01-15T10:00:00.000Z');

export function insertCharge(db: Db, c: { id: string; merchant: string; amount_minor: number; currency: string; refunded_minor?: number; created_at?: string }): void {
  db.prepare('INSERT INTO charges (id, merchant_id, amount_minor, currency, status, captured_minor, refunded_minor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(c.id, c.merchant, c.amount_minor, c.currency, c.refunded_minor ? 'refunded' : 'captured', c.amount_minor, c.refunded_minor ?? 0, c.created_at ?? '2026-01-15T10:00:00.000Z');
}

export function insertOutbox(db: Db, event: { event_id: string; type: string; charge_id: string; [k: string]: unknown }, now = T0): void {
  db.prepare('INSERT INTO outbox (event_id, event_type, event_version, aggregate_id, payload, created_at, next_attempt_at) VALUES (?, ?, 1, ?, ?, ?, ?)')
    .run(event.event_id, event.type, event.charge_id, JSON.stringify(event), now, now);
}

export const captured = (id: string, charge: string, amount = 1000, currency = 'USD') => ({
  type: 'charge.captured' as const, version: 1 as const, event_id: id, charge_id: charge, merchant_id: 'm_a',
  amount_minor: amount, currency, occurred_at: '2026-01-15T10:00:00.000Z',
});
