import { esc } from '../lib/html.ts';
import { formatPrice } from '../lib/format.ts';
import type { Product } from '../lib/db/products.ts';

export interface ProductCardProps {
  product: Product;
  /** undefined = signed out (no heart) */
  wishlisted?: boolean;
}

export function WishlistButton({ product, wishlisted }: { product: Product; wishlisted: boolean }): string {
  const label = wishlisted ? `Remove ${product.name} from wishlist` : `Add ${product.name} to wishlist`;
  return `<button type="button" class="wishlist-toggle" data-product-id="${esc(product.id)}" aria-pressed="${wishlisted}" aria-label="${esc(label)}">${wishlisted ? '&#9829;' : '&#9825;'}</button>`;
}

export function ProductCard({ product, wishlisted }: ProductCardProps): string {
  const onSale = product.compare_at_cents !== null && product.compare_at_cents > product.price_cents;
  return `<article class="product-card" data-product-id="${esc(product.id)}">
  <img class="product-card__image" src="${esc(product.image)}" alt="" width="400" height="400" loading="lazy">
  <h3 class="product-card__name" title="${esc(product.name)}">${esc(product.name)}</h3>
  ${wishlisted === undefined ? '' : WishlistButton({ product, wishlisted })}
  <p class="product-card__prices">
    <span class="price${onSale ? ' price--sale' : ''}"><span class="sr-only">${onSale ? 'Sale price' : 'Price'}</span> ${formatPrice(product.price_cents)}</span>
    ${onSale ? `<s class="price price--original"><span class="sr-only">Original price</span> ${formatPrice(product.compare_at_cents as number)}</s>` : ''}
  </p>
  <button type="button" class="btn btn-secondary product-card__add" data-product-id="${esc(product.id)}">Add to cart</button>
</article>`;
}
