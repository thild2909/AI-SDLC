// Outbox publisher: hands pending outbox rows to a transport (the settlement consumer, webhooks, a broker...).
// Retry policy per ADR-0007 (Accepted; ADR-0009 is only Proposed and does not supersede it):
//   1 attempt + at most 5 retries; delay before retry n = min(30 s * 2^(n-1), 10 min) -> 30s, 1m, 2m, 4m, 8m;
//   after the 5th retry fails the event is moved to outbox_dead_letter and removed from outbox.
import { tx, type Db } from '../../../../packages/db/src/index.ts';
import type { PaymentEvent } from '../../../../packages/contracts/src/index.ts';

export interface Transport {
  publish(event: PaymentEvent): Promise<void>;
}

export const MAX_RETRIES = 5;
export const BASE_DELAY_MS = 30_000;
export const MAX_DELAY_MS = 10 * 60_000;

/** Delay before retry `n` (1-based). */
export const retryDelayMs = (n: number) => Math.min(BASE_DELAY_MS * 2 ** (n - 1), MAX_DELAY_MS);

interface OutboxRow { id: number; payload: string; attempts: number }

export interface PublishResult { published: number; failed: number; deadLettered: number }

function deadLetter(db: Db, id: number, attempts: number, error: string, now: number): void {
  tx(db, () => {
    db.prepare(
      `INSERT INTO outbox_dead_letter (outbox_id, event_id, event_type, event_version, aggregate_id, payload, created_at, attempts, last_error, dead_lettered_at)
       SELECT id, event_id, event_type, event_version, aggregate_id, payload, created_at, ?, ?, ? FROM outbox WHERE id = ?`,
    ).run(attempts, error, now, id);
    db.prepare('DELETE FROM outbox WHERE id = ?').run(id);
  });
}

/** Publishes every due row once (ordered by id). Failures are retried / dead-lettered per ADR-0007. */
export async function publishPending(db: Db, transport: Transport, now: number, batchSize = 100): Promise<PublishResult> {
  const rows = db
    .prepare('SELECT id, payload, attempts FROM outbox WHERE published_at IS NULL AND next_attempt_at <= ? ORDER BY id LIMIT ?')
    .all(now, batchSize) as unknown as OutboxRow[];
  const result: PublishResult = { published: 0, failed: 0, deadLettered: 0 };
  for (const row of rows) {
    try {
      await transport.publish(JSON.parse(row.payload) as PaymentEvent);
      db.prepare('UPDATE outbox SET published_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?').run(now, row.id);
      result.published++;
    } catch (e) {
      const attempts = row.attempts + 1;
      const error = String((e as Error)?.message ?? e);
      const retriesSoFar = attempts - 1;
      if (retriesSoFar >= MAX_RETRIES) {
        deadLetter(db, row.id, attempts, error, now);
        result.deadLettered++;
      } else {
        db.prepare('UPDATE outbox SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?')
          .run(attempts, now + retryDelayMs(attempts), error, row.id);
        result.failed++;
      }
    }
  }
  return result;
}
