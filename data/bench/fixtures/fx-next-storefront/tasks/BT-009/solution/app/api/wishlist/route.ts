import { getSessionUser } from '../../../lib/auth/session.ts';
import { getProduct } from '../../../lib/db/products.ts';
import { addToWishlist, listWishlist, removeFromWishlist } from '../../../lib/wishlist/wishlist.ts';

const unauthorized = () => Response.json({ error: 'unauthorized' }, { status: 401 });

function items(userId: string) {
  return listWishlist(userId).map((p) => ({ productId: p.id, name: p.name, price_cents: p.price_cents }));
}

export async function GET(request: Request): Promise<Response> {
  const user = getSessionUser(request);
  if (!user) return unauthorized();
  return Response.json({ items: items(user.id) });
}

export async function POST(request: Request): Promise<Response> {
  const user = getSessionUser(request);
  if (!user) return unauthorized();
  const body = (await request.json().catch(() => null)) as { productId?: unknown } | null;
  const productId = typeof body?.productId === 'string' ? body.productId : '';
  if (!getProduct(productId)) return Response.json({ error: 'product_not_found' }, { status: 404 });
  addToWishlist(user.id, productId);
  return Response.json({ items: items(user.id) }, { status: 201 });
}

export async function DELETE(request: Request): Promise<Response> {
  const user = getSessionUser(request);
  if (!user) return unauthorized();
  const productId = new URL(request.url).searchParams.get('productId') ?? '';
  if (!getProduct(productId)) return Response.json({ error: 'product_not_found' }, { status: 404 });
  removeFromWishlist(user.id, productId);
  return Response.json({ items: items(user.id) });
}
