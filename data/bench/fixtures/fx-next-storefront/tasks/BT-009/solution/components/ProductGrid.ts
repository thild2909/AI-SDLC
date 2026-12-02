import type { Product } from '../lib/db/products.ts';
import { ProductCard } from './ProductCard.ts';

export interface ProductGridProps {
  products: Product[];
  /** ids on the signed-in user's wishlist; omit when signed out */
  wishlistedIds?: Set<string>;
}

export function ProductGrid({ products, wishlistedIds }: ProductGridProps): string {
  if (products.length === 0) return `<p class="empty">No products yet.</p>`;
  return `<div class="product-grid">\n${products.map((product) => ProductCard({ product, wishlisted: wishlistedIds ? wishlistedIds.has(product.id) : undefined })).join('\n')}\n</div>`;
}
