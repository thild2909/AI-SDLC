import { listProducts } from '../../../lib/db/products.ts';

export async function GET(request: Request): Promise<Response> {
  const category = new URL(request.url).searchParams.get('category') ?? undefined;
  return Response.json({ items: listProducts(category) });
}
