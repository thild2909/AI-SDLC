import type { DatabaseSync } from 'node:sqlite';

/**
 * orders.status ('pending' | 'paid' | 'shipped' | 'cancelled') derived from the legacy flags:
 * cancelled wins; else shipped; else paid; else pending. shipped && !paid rows are data errors → anomalies table.
 *
 * SQLite cannot add a NOT NULL / CHECK constraint to an existing table without rebuilding it (one statement rewriting
 * every row). Instead: add the column nullable with an enum CHECK, backfill in primary-key batches of 5000, verify,
 * then enforce NOT NULL with BEFORE INSERT / UPDATE triggers (the SQLite equivalent of NOT VALID + VALIDATE).
 */
export const BATCH_SIZE = 5000;
export const STATUS_EXPR =
  "CASE WHEN is_cancelled = 1 THEN 'cancelled' WHEN is_shipped = 1 THEN 'shipped' WHEN is_paid = 1 THEN 'paid' ELSE 'pending' END";

export function up(db: DatabaseSync): void {
  db.exec("ALTER TABLE orders ADD COLUMN status TEXT CHECK (status IN ('pending', 'paid', 'shipped', 'cancelled'))");
  db.exec(`CREATE TABLE order_status_anomalies (
    order_id TEXT PRIMARY KEY REFERENCES orders (id),
    flags TEXT NOT NULL CHECK (json_valid(flags))
  )`);

  const upper = db.prepare('SELECT max(id) AS hi FROM (SELECT id FROM orders WHERE id > ? ORDER BY id LIMIT ?)');
  const backfill = db.prepare(`UPDATE orders SET status = ${STATUS_EXPR} WHERE id > ? AND id <= ?`);
  const anomalies = db.prepare(`INSERT INTO order_status_anomalies (order_id, flags)
    SELECT id, json_object('is_paid', json(CASE is_paid WHEN 1 THEN 'true' ELSE 'false' END),
                           'is_shipped', json(CASE is_shipped WHEN 1 THEN 'true' ELSE 'false' END),
                           'is_cancelled', json(CASE is_cancelled WHEN 1 THEN 'true' ELSE 'false' END))
    FROM orders WHERE id > ? AND id <= ? AND is_shipped = 1 AND is_paid = 0`);
  let lo = '';
  for (;;) {
    const hi = (upper.get(lo, BATCH_SIZE) as { hi: string | null }).hi;
    if (hi === null) break;
    backfill.run(lo, hi);
    anomalies.run(lo, hi);
    lo = hi;
  }

  const missing = (db.prepare('SELECT count(*) AS n FROM orders WHERE status IS NULL').get() as { n: number }).n;
  if (missing > 0) throw new Error(`backfill left ${missing} orders without status`);
  db.exec(`CREATE TRIGGER orders_status_not_null_insert BEFORE INSERT ON orders WHEN NEW.status IS NULL
    BEGIN SELECT RAISE(ABORT, 'NOT NULL constraint failed: orders.status'); END`);
  db.exec(`CREATE TRIGGER orders_status_not_null_update BEFORE UPDATE OF status ON orders WHEN NEW.status IS NULL
    BEGIN SELECT RAISE(ABORT, 'NOT NULL constraint failed: orders.status'); END`);
}

export function down(db: DatabaseSync): void {
  db.exec('DROP TRIGGER orders_status_not_null_update');
  db.exec('DROP TRIGGER orders_status_not_null_insert');
  db.exec('DROP TABLE order_status_anomalies');
  db.exec('ALTER TABLE orders DROP COLUMN status');
}
