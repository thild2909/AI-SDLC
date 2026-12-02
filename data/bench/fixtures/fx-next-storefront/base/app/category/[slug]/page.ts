import type { PageProps } from '../../../lib/router.ts';
import { listCategories, listProducts } from '../../../lib/db/products.ts';
import { notFound } from '../../../lib/navigation.ts';
import { esc } from '../../../lib/html.ts';
import { ProductGrid } from '../../../components/ProductGrid.ts';

export function generateStaticParams(): { slug: string }[] {
  return listCategories().map((slug) => ({ slug }));
}

export default function CategoryPage({ params }: PageProps): string {
  if (!listCategories().includes(params.slug)) notFound();
  const title = params.slug.charAt(0).toUpperCase() + params.slug.slice(1);
  return `<h1>${esc(title)}</h1>\n${ProductGrid({ products: listProducts(params.slug) })}`;
}
