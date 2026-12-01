/** Canonical JSON for "did the content change?" checks: sorted keys, no formatting. Unparseable text is returned as-is. */
export function canonicalJson(text: string): string {
  try { return JSON.stringify(sortKeys(JSON.parse(text))); } catch { return text; }
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}
