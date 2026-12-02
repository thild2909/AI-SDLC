import { esc } from '../lib/html.ts';
import type { User } from '../lib/auth/session.ts';

export interface HeaderProps {
  user: User | null;
  cartCount: number;
  wishlistCount?: number;
}

export function Header({ user, cartCount, wishlistCount = 0 }: HeaderProps): string {
  return `<header class="site-header">
  <a class="skip-link" href="#main">Skip to content</a>
  <a class="site-header__brand" href="/">Storefront</a>
  <nav class="site-header__nav" aria-label="Main">
    <a href="/category/shoes">Shoes</a>
    <a href="/category/bags">Bags</a>
    ${user ? `<a href="/wishlist">Wishlist <span class="badge" data-testid="wishlist-count">${wishlistCount}</span></a>` : ''}
    <a href="/cart">Cart <span class="badge" data-testid="cart-count">${cartCount}</span></a>
    ${user ? `<span class="site-header__user">Hi, ${esc(user.name)}</span>` : `<a href="/login">Sign in</a>`}
  </nav>
</header>`;
}
