import { validateEvent, type PaymentEvent } from '../../../packages/contracts/src/index.ts';
import type { Ctx } from './ctx.ts';

/** Appends an event to the transactional outbox. Call INSIDE the transaction that writes the business row. */
export function enqueue(ctx: Ctx, event: PaymentEvent): void {
  const r = validateEvent(event);
  if (!r.ok) throw new Error(`invalid ${event.type} event: ${JSON.stringify(r.issues)}`);
  ctx.db
    .prepare('INSERT INTO outbox (event_id, event_type, event_version, aggregate_id, payload, created_at, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(event.event_id, event.type, event.version, event.charge_id, JSON.stringify(event), ctx.now(), ctx.now());
}
