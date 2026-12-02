/** Client-side heart toggle: optimistic update, rollback + inline error on failure (pure, testable without a browser). */
export interface WishlistToggleState {
  productId: string;
  pressed: boolean;
  error: string | null;
}

export interface ToggleDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  onChange: (state: WishlistToggleState) => void;
}

export async function toggleWishlist(state: WishlistToggleState, { fetch, onChange }: ToggleDeps): Promise<WishlistToggleState> {
  const optimistic: WishlistToggleState = { ...state, pressed: !state.pressed, error: null };
  onChange(optimistic);
  try {
    const res = optimistic.pressed
      ? await fetch('/api/wishlist', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ productId: state.productId }) })
      : await fetch(`/api/wishlist?productId=${encodeURIComponent(state.productId)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return optimistic;
  } catch {
    const rolledBack: WishlistToggleState = { ...state, error: 'Could not update your wishlist. Please try again.' };
    onChange(rolledBack);
    return rolledBack;
  }
}
