import type { DatabaseSync } from 'node:sqlite';

export interface SeedProduct {
  id: string;
  name: string;
  category: string;
  price_cents: number;
  compare_at_cents: number | null;
}

export const PRODUCTS: SeedProduct[] = [
  { id: 'p_trail', name: 'Ultralight Trail Running Shoe with Extra-Wide Toebox and Reflective Heel Overlays', category: 'shoes', price_cents: 12900, compare_at_cents: 18900 },
  { id: 'p_court', name: 'Court Classic Sneaker', category: 'shoes', price_cents: 7900, compare_at_cents: null },
  { id: 'p_loafer', name: 'Suede Penny Loafer', category: 'shoes', price_cents: 11000, compare_at_cents: 14500 },
  { id: 'p_hyper', name: 'HyperCushionMaxStabilityRunningTrainerProEdition', category: 'shoes', price_cents: 124900, compare_at_cents: 149900 },
  { id: 'p_sandal', name: 'Everyday Sandal', category: 'shoes', price_cents: 3900, compare_at_cents: null },
  { id: 'p_tote', name: 'Canvas Tote', category: 'bags', price_cents: 5000, compare_at_cents: null },
  { id: 'p_pack', name: 'Commuter Backpack', category: 'bags', price_cents: 8900, compare_at_cents: 9900 },
];

export const USERS = [
  { id: 'u_alice', email: 'alice@example.com', name: 'Alice' },
  { id: 'u_bob', email: 'bob@example.com', name: 'Bob' },
];

export function seed(db: DatabaseSync): void {
  const row = db.prepare('SELECT COUNT(*) AS n FROM products').get() as { n: number };
  if (row.n > 0) return;
  const insP = db.prepare('INSERT INTO products (id, slug, name, category, price_cents, compare_at_cents, image) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const p of PRODUCTS) {
    insP.run(p.id, p.id.slice(2), p.name, p.category, p.price_cents, p.compare_at_cents, `/images/${p.id}.jpg`);
  }
  const insU = db.prepare('INSERT INTO users (id, email, name) VALUES (?, ?, ?)');
  for (const u of USERS) insU.run(u.id, u.email, u.name);
}
