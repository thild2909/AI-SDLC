// Webhook delivery: fans outbox events out to subscribed endpoints and delivers them with retries.
// First attempt immediately, retries after 1m, 5m, 30m, 2h, 6h (6 attempts); then the delivery is marked failed.
// Only 2xx counts as delivered; each request times out after 10 s.
import { tx, type Db } from '../../../../packages/db/src/index.ts';
import { SIGNATURE_HEADER, signWebhookPayload } from '../../../../packages/contracts/src/index.ts';
import { open } from '../../../../packages/crypto/src/index.ts';

export const BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000] as const;
export const MAX_ATTEMPTS = BACKOFF_MS.length + 1;
export const TIMEOUT_MS = 10_000;

export interface DeliverDeps {
  db: Db;
  now: () => number;
  fetch: typeof fetch;
  secretsKey: Uint8Array;
}

interface OutboxRow { id: number; event_id: string; event_type: string; payload: string }
interface EndpointRow { id: string; events: string }
interface DueRow { id: number; endpoint_id: string; payload: string; attempts: number; url: string; secret_ref: string }

/** Creates one pending delivery per (subscribed endpoint of the event's merchant, new outbox event). */
export function fanOut(db: Db, now: number): number {
  return tx(db, () => {
    const cursor = (db.prepare("SELECT last_outbox_id FROM webhook_fanout_cursor WHERE name = 'webhooks'").get() as { last_outbox_id: number } | undefined)?.last_outbox_id ?? 0;
    const events = db.prepare('SELECT id, event_id, event_type, payload FROM outbox WHERE id > ? ORDER BY id').all(cursor) as unknown as OutboxRow[];
    const ins = db.prepare('INSERT OR IGNORE INTO webhook_deliveries (endpoint_id, event_id, payload, next_attempt_at) VALUES (?, ?, ?, ?)');
    let created = 0;
    for (const e of events) {
      const merchant = (JSON.parse(e.payload) as { merchant_id: string }).merchant_id;
      const endpoints = db.prepare('SELECT id, events FROM webhook_endpoints WHERE merchant_id = ? AND deleted_at IS NULL').all(merchant) as unknown as EndpointRow[];
      for (const ep of endpoints) {
        if (!(JSON.parse(ep.events) as string[]).includes(e.event_type)) continue;
        created += Number(ins.run(ep.id, e.event_id, e.payload, now).changes);
      }
    }
    if (events.length) {
      db.prepare("INSERT INTO webhook_fanout_cursor (name, last_outbox_id) VALUES ('webhooks', ?) ON CONFLICT (name) DO UPDATE SET last_outbox_id = excluded.last_outbox_id")
        .run(events[events.length - 1].id);
    }
    return created;
  });
}

async function attempt(deps: DeliverDeps, d: DueRow, now: number): Promise<{ status: number | null; error: string | null }> {
  const secret = open(d.secret_ref, deps.secretsKey);
  const signature = signWebhookPayload(secret, Math.floor(now / 1000), d.payload);
  try {
    const res = await deps.fetch(d.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: signature },
      body: d.payload,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { status: res.status, error: null };
  } catch (e) {
    return { status: null, error: String((e as Error)?.message ?? e) };
  }
}

export interface DeliverResult { delivered: number; retried: number; failed: number }

export async function deliverWebhooks(deps: DeliverDeps): Promise<DeliverResult> {
  const now = deps.now();
  fanOut(deps.db, now);
  const due = deps.db
    .prepare(
      `SELECT d.id, d.endpoint_id, d.payload, d.attempts, e.url, e.secret_ref
         FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
        WHERE d.status = 'pending' AND d.next_attempt_at <= ? ORDER BY d.next_attempt_at, d.id`,
    )
    .all(now) as unknown as DueRow[];
  const result: DeliverResult = { delivered: 0, retried: 0, failed: 0 };
  for (const d of due) {
    const { status, error } = await attempt(deps, d, now);
    const n = d.attempts + 1;
    deps.db.prepare('INSERT INTO webhook_attempts (delivery_id, attempt, attempted_at, http_status, error) VALUES (?, ?, ?, ?, ?)').run(d.id, n, now, status, error);
    if (status !== null && status >= 200 && status < 300) {
      deps.db.prepare("UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, last_status = ?, last_error = NULL, delivered_at = ? WHERE id = ?").run(n, status, now, d.id);
      result.delivered++;
    } else if (n >= MAX_ATTEMPTS) {
      deps.db.prepare("UPDATE webhook_deliveries SET status = 'failed', attempts = ?, last_status = ?, last_error = ? WHERE id = ?").run(n, status, error, d.id);
      result.failed++;
    } else {
      deps.db.prepare('UPDATE webhook_deliveries SET attempts = ?, last_status = ?, last_error = ?, next_attempt_at = ? WHERE id = ?').run(n, status, error, now + BACKOFF_MS[n - 1], d.id);
      result.retried++;
    }
  }
  return result;
}
