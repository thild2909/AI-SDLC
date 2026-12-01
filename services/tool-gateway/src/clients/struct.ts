/** google.protobuf.Struct <-> plain JSON (proto-loader with oneofs: true). */
export interface PValue {
  kind?: string;
  nullValue?: string | number;
  numberValue?: number;
  stringValue?: string;
  boolValue?: boolean;
  structValue?: PStruct;
  listValue?: { values?: PValue[] };
}
export interface PStruct { fields?: Record<string, PValue> }

export function toValue(v: unknown, depth = 0): PValue {
  if (depth > 64) return { stringValue: '[depth limit]' };
  if (v === null || v === undefined) return { nullValue: 'NULL_VALUE' };
  if (typeof v === 'number') return Number.isFinite(v) ? { numberValue: v } : { stringValue: String(v) };
  if (typeof v === 'bigint') return { stringValue: v.toString() };
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  if (Array.isArray(v)) return { listValue: { values: v.map((x) => toValue(x, depth + 1)) } };
  if (v instanceof Date) return { stringValue: v.toISOString() };
  if (typeof v === 'object') return { structValue: toStruct(v as Record<string, unknown>, depth + 1) };
  return { stringValue: String(v) };
}

export function toStruct(o: Record<string, unknown>, depth = 0): PStruct {
  const fields: Record<string, PValue> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) fields[k] = toValue(v, depth);
  return { fields };
}

export function fromValue(v: PValue | undefined): unknown {
  if (!v) return null;
  const kind = v.kind ?? Object.keys(v).find((k) => k.endsWith('Value') && (v as Record<string, unknown>)[k] !== undefined);
  switch (kind) {
    case 'numberValue': return v.numberValue ?? 0;
    case 'stringValue': return v.stringValue ?? '';
    case 'boolValue': return v.boolValue ?? false;
    case 'structValue': return fromStruct(v.structValue);
    case 'listValue': return (v.listValue?.values ?? []).map(fromValue);
    default: return null;
  }
}

export function fromStruct(s: PStruct | undefined | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s?.fields ?? {})) out[k] = fromValue(v);
  return out;
}
