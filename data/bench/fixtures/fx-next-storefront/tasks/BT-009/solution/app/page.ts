import type { PageProps } from '../lib/router.ts';
import { listProducts } from '../lib/db/products.ts';
import { getSessionUser } from '../lib/auth/session.ts';
import { wishlistIds } from '../lib/wishlist/wishlist.ts';
import { ProductGrid } from '../components/ProductGrid.ts';

export default function HomePage({ request }: PageProps): string {
  const user = getSessionUser(request);
  return `<h1>New arrivals</h1>\n${ProductGrid({ products: listProducts(), wishlistedIds: user ? wishlistIds(user.id) : undefined })}`;
}
