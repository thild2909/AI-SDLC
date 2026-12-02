import type { PageProps } from '../lib/router.ts';
import { listProducts } from '../lib/db/products.ts';
import { ProductGrid } from '../components/ProductGrid.ts';

export default function HomePage(_props: PageProps): string {
  return `<h1>New arrivals</h1>\n${ProductGrid({ products: listProducts() })}`;
}
