import { getDb } from '../db/client.ts';
import type { Product } from '../db/products.ts';

export function listWishlist(userId: string): Product[] {
  return getDb().prepare(
    `SELECT p.* FROM wishlist_items w JOIN products p ON p.id = w.product_id
      WHERE w.user_id = ? ORDER BY w.created_at, w.rowid`,
  ).all(userId) as unknown as Product[];
}

export function wishlistIds(userId: string | null | undefined): Set<string> {
  if (!userId) return new Set();
  return new Set((getDb().prepare('SELECT product_id FROM wishlist_items WHERE user_id = ?').all(userId) as { product_id: string }[])
    .map((r) => r.product_id));
}

export function addToWishlist(userId: string, productId: string): void {
  getDb().prepare('INSERT INTO wishlist_items (user_id, product_id, created_at) VALUES (?, ?, ?) ON CONFLICT (user_id, product_id) DO NOTHING')
    .run(userId, productId, new Date().toISOString());
}

export function removeFromWishlist(userId: string, productId: string): void {
  getDb().prepare('DELETE FROM wishlist_items WHERE user_id = ? AND product_id = ?').run(userId, productId);
}

export function wishlistCount(userId: string): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM wishlist_items WHERE user_id = ?').get(userId) as { n: number }).n;
}
