/** Next.js searchParams helpers. Pure. */
export type SearchParams = Record<string, string | string[] | undefined>;
export const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v) || undefined;
export function firstOf<T extends string>(v: string | string[] | undefined, allowed: readonly T[]): T | undefined {
  const s = first(v);
  return s && (allowed as readonly string[]).includes(s) ? (s as T) : undefined;
}
/** Build a query string from defined values (keeps existing ones unless overridden with undefined). */
export function withParams(base: SearchParams, patch: Record<string, string | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(base)) { const f = first(v); if (f !== undefined && !(k in patch)) p.set(k, f); }
  for (const [k, v] of Object.entries(patch)) if (v !== undefined && v !== '') p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
}
