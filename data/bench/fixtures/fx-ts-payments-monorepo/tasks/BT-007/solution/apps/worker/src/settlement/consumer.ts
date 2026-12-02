// Settlement consumer: turns payment events into balanced double-entry ledger postings.
// Idempotent per event_id, and per refund_id for refund.created (a refund re-emitted under a new event id).
import { tx, type Db } from '../../../../packages/db/src/index.ts';
import { validateEvent, type PaymentEvent } from '../../../../packages/contracts/src/index.ts';

export type SettleOutcome = 'applied' | 'duplicate' | 'ignored';

interface Posting { debit: string; credit: string }

/** Ledger accounts debited/credited per event type; events not listed are acknowledged without postings. */
export const POSTINGS: Readonly<Record<string, Posting>> = Object.freeze({
  'charge.captured': { debit: 'psp_clearing', credit: 'merchant_balance' },
  'charge.refunded': { debit: 'merchant_balance', credit: 'customer_refunds' },
  'refund.created': { debit: 'merchant_balance', credit: 'customer_refunds' },
});

const claim = (db: Db, key: string, now: number) =>
  db.prepare('INSERT OR IGNORE INTO processed_events (event_id, processed_at) VALUES (?, ?)').run(key, now).changes === 1;

export function settle(db: Db, event: PaymentEvent, now: number): SettleOutcome {
  const v = validateEvent(event);
  if (!v.ok) throw new Error(`invalid event: ${JSON.stringify(v.issues)}`);
  return tx(db, () => {
    if (!claim(db, event.event_id, now)) return 'duplicate';
    if (event.type === 'refund.created' && !claim(db, `refund:${event.refund_id}`, now)) return 'duplicate';
    // Charges refunded through the refunds API are posted per refund.created; charge.refunded only posts for
    // legacy full refunds that have no refund rows.
    if (event.type === 'charge.refunded') {
      const n = (db.prepare('SELECT count(*) AS n FROM refunds WHERE charge_id = ?').get(event.charge_id) as { n: number }).n;
      if (n > 0) return 'ignored';
    }
    const p = POSTINGS[event.type];
    if (!p) return 'ignored';
    const ins = db.prepare(
      'INSERT INTO ledger_entries (source_event_id, charge_id, account, direction, amount_minor, currency, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    ins.run(event.event_id, event.charge_id, p.debit, 'debit', event.amount_minor, event.currency, now);
    ins.run(event.event_id, event.charge_id, p.credit, 'credit', event.amount_minor, event.currency, now);
    return 'applied';
  });
}

/** Transport that delivers outbox events straight into the ledger (in-process deployment). */
export function settlementTransport(db: Db, now: () => number) {
  return { publish: async (event: PaymentEvent) => void settle(db, event, now()) };
}
