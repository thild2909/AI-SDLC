import { randomUUID } from 'node:crypto';
import { getDb } from '../db/client.ts';
import { parseCookies, serializeCookie } from '../cookies.ts';
import type { CartLine } from './totals.ts';

export const CART_COOKIE = 'cart';

export function getCartId(request: Request): string | null {
  const id = parseCookies(request)[CART_COOKIE];
  if (!id) return null;
  return getDb().prepare('SELECT id FROM carts WHERE id = ?').get(id) ? id : null;
}

export function createCart(): string {
  const id = randomUUID();
  getDb().prepare('INSERT INTO carts (id, created_at) VALUES (?, ?)').run(id, new Date().toISOString());
  return id;
}

export function cartCookie(id: string): string {
  return serializeCookie(CART_COOKIE, id);
}

export function addItem(cartId: string, productId: string, qty: number): void {
  getDb().prepare(
    'INSERT INTO cart_items (cart_id, product_id, qty) VALUES (?, ?, ?) ON CONFLICT (cart_id, product_id) DO UPDATE SET qty = qty + excluded.qty',
  ).run(cartId, productId, qty);
}

export function getCartLines(cartId: string | null): CartLine[] {
  if (!cartId) return [];
  return getDb().prepare(
    `SELECT ci.product_id, p.name, p.price_cents AS unit_cents, ci.qty
       FROM cart_items ci JOIN products p ON p.id = ci.product_id
      WHERE ci.cart_id = ? ORDER BY p.rowid`,
  ).all(cartId) as unknown as CartLine[];
}
