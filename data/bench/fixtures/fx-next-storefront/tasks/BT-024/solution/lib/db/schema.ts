import type { DatabaseSync } from 'node:sqlite';

/** Plain SQL DDL (the stand-in for a Drizzle schema), applied in order by migrate(). */
export const schema: Record<string, string> = {
  users: `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL
  )`,
  sessions: `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL
  )`,
  products: `CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    compare_at_cents INTEGER,
    image TEXT NOT NULL
  )`,
  carts: `CREATE TABLE IF NOT EXISTS carts (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  )`,
  cart_items: `CREATE TABLE IF NOT EXISTS cart_items (
    cart_id TEXT NOT NULL REFERENCES carts(id),
    product_id TEXT NOT NULL REFERENCES products(id),
    qty INTEGER NOT NULL CHECK (qty > 0),
    PRIMARY KEY (cart_id, product_id)
  )`,
  // Started for a promo experiment in 2025 and never wired up. Nothing reads or writes it yet.
  discount_codes: `CREATE TABLE IF NOT EXISTS discount_codes (
    code TEXT PRIMARY KEY,
    percent_off INTEGER,
    amount_off_cents INTEGER,
    expires_at TEXT,
    max_redemptions INTEGER,
    times_redeemed INTEGER NOT NULL DEFAULT 0,
    CHECK ((percent_off IS NULL) <> (amount_off_cents IS NULL))
  )`,
  cart_discounts: `CREATE TABLE IF NOT EXISTS cart_discounts (
    cart_id TEXT PRIMARY KEY REFERENCES carts(id),
    code TEXT NOT NULL REFERENCES discount_codes(code)
  )`,
};

export function migrate(db: DatabaseSync): void {
  for (const ddl of Object.values(schema)) db.exec(ddl);
}
