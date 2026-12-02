/** 12345 → "$123.45" (deterministic, no Intl). */
export function formatPrice(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const [int, dec] = (Math.abs(cents) / 100).toFixed(2).split('.');
  return `${sign}$${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${dec}`;
}
