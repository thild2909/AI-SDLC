import type { PageProps } from '../../lib/router.ts';
import { getSessionUser } from '../../lib/auth/session.ts';
import { listWishlist } from '../../lib/wishlist/wishlist.ts';
import { ProductGrid } from '../../components/ProductGrid.ts';

export default function WishlistPage({ request }: PageProps): string {
  const user = getSessionUser(request);
  if (!user) return `<h1>Your wishlist</h1><p><a href="/login">Sign in</a> to see your wishlist.</p>`;
  const products = listWishlist(user.id);
  if (products.length === 0) return `<h1>Your wishlist</h1><p>Your wishlist is empty.</p>`;
  return `<h1>Your wishlist</h1>\n${ProductGrid({ products, wishlistedIds: new Set(products.map((p) => p.id)) })}`;
}
