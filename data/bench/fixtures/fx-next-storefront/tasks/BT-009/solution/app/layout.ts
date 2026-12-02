import { Header } from '../components/Header.ts';
import { getSessionUser } from '../lib/auth/session.ts';
import { getCartId, getCartLines } from '../lib/cart/cart.ts';
import { wishlistCount } from '../lib/wishlist/wishlist.ts';

export default function RootLayout({ children, request }: { children: string; request: Request }): string {
  const user = getSessionUser(request);
  const cartCount = getCartLines(getCartId(request)).reduce((n, l) => n + l.qty, 0);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Storefront</title>
<link rel="stylesheet" href="/globals.css">
</head>
<body>
${Header({ user, cartCount, wishlistCount: user ? wishlistCount(user.id) : 0 })}
<main id="main" class="container">
${children}
</main>
</body>
</html>`;
}
