// Outbox publisher: hands pending outbox rows to a transport (the settlement consumer, webhooks, a broker...).
import type { Db } from '../../../../packages/db/src/index.ts';
import type { PaymentEvent } from '../../../../packages/contracts/src/index.ts';

export interface Transport {
  publish(event: PaymentEvent): Promise<void>;
}

export const RETRY_DELAY_MS = 30_000;

interface OutboxRow { id: number; payload: string; attempts: number }

export interface PublishResult { published: number; failed: number }

/** Publishes every due row once (ordered by id). A failed row is retried every RETRY_DELAY_MS. */
export async function publishPending(db: Db, transport: Transport, now: number, batchSize = 100): Promise<PublishResult> {
  const rows = db
    .prepare('SELECT id, payload, attempts FROM outbox WHERE published_at IS NULL AND next_attempt_at <= ? ORDER BY id LIMIT ?')
    .all(now, batchSize) as unknown as OutboxRow[];
  const result: PublishResult = { published: 0, failed: 0 };
  for (const row of rows) {
    try {
      await transport.publish(JSON.parse(row.payload) as PaymentEvent);
      db.prepare('UPDATE outbox SET published_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?').run(now, row.id);
      result.published++;
    } catch (e) {
      db.prepare('UPDATE outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE id = ?')
        .run(now + RETRY_DELAY_MS, String((e as Error)?.message ?? e), row.id);
      result.failed++;
    }
  }
  return result;
}
