import type { Product } from '../lib/db/products.ts';
import { ProductCard } from './ProductCard.ts';

export interface ProductGridProps {
  products: Product[];
}

export function ProductGrid({ products }: ProductGridProps): string {
  if (products.length === 0) return `<p class="empty">No products yet.</p>`;
  return `<div class="product-grid">\n${products.map((product) => ProductCard({ product })).join('\n')}\n</div>`;
}
