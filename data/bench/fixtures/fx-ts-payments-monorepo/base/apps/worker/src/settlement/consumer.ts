// Settlement consumer: turns payment events into balanced double-entry ledger postings. Idempotent per event_id.
import { tx, type Db } from '../../../../packages/db/src/index.ts';
import { validateEvent, type PaymentEvent } from '../../../../packages/contracts/src/index.ts';

export type SettleOutcome = 'applied' | 'duplicate' | 'ignored';

interface Posting { debit: string; credit: string }

/** Ledger accounts debited/credited per event type; events not listed are acknowledged without postings. */
export const POSTINGS: Readonly<Record<string, Posting>> = Object.freeze({
  'charge.captured': { debit: 'psp_clearing', credit: 'merchant_balance' },
  'charge.refunded': { debit: 'merchant_balance', credit: 'customer_refunds' },
});

export function settle(db: Db, event: PaymentEvent, now: number): SettleOutcome {
  const v = validateEvent(event);
  if (!v.ok) throw new Error(`invalid event: ${JSON.stringify(v.issues)}`);
  return tx(db, () => {
    const fresh = db.prepare('INSERT OR IGNORE INTO processed_events (event_id, processed_at) VALUES (?, ?)').run(event.event_id, now);
    if (fresh.changes === 0) return 'duplicate';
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
