import { esc } from '../lib/html.ts';
import type { User } from '../lib/auth/session.ts';

export interface HeaderProps {
  user: User | null;
  cartCount: number;
}

export function Header({ user, cartCount }: HeaderProps): string {
  return `<header class="site-header">
  <a class="skip-link" href="#main">Skip to content</a>
  <a class="site-header__brand" href="/">Storefront</a>
  <nav class="site-header__nav" aria-label="Main">
    <a href="/category/shoes">Shoes</a>
    <a href="/category/bags">Bags</a>
    <a href="/cart">Cart <span class="badge" data-testid="cart-count">${cartCount}</span></a>
    ${user ? `<span class="site-header__user">Hi, ${esc(user.name)}</span>` : `<a href="/login">Sign in</a>`}
  </nav>
</header>`;
}
