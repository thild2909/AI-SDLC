import { getDb } from './client.ts';

export interface Product {
  id: string;
  slug: string;
  name: string;
  category: string;
  price_cents: number;
  compare_at_cents: number | null;
  image: string;
}

export function listProducts(category?: string): Product[] {
  const db = getDb();
  return (category
    ? db.prepare('SELECT * FROM products WHERE category = ? ORDER BY rowid').all(category)
    : db.prepare('SELECT * FROM products ORDER BY rowid').all()) as unknown as Product[];
}

export function getProduct(id: string): Product | undefined {
  return getDb().prepare('SELECT * FROM products WHERE id = ?').get(id) as unknown as Product | undefined;
}

export function listCategories(): string[] {
  return (getDb().prepare('SELECT DISTINCT category FROM products ORDER BY category').all() as { category: string }[])
    .map((r) => r.category);
}
