/** Small shared utilities: ids, canonical JSON, hashing, clock. */
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';

export type IdPrefix =
  | 'wi' | 'spec' | 'wf' | 't' | 'pd' | 'iv' | 'unk' | 'gr' | 'ap' | 'evt' | 'q' | 'am' | 'bud' | 'prj' | 'repo' | 'pa' | 'req';
export const newId = (prefix: IdPrefix) => `${prefix}_${ulid().toLowerCase()}`;

/** Deterministic JSON: sorted keys, undefined dropped. Used for every content hash. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}
function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) {
      const val = (v as Record<string, unknown>)[k];
      if (val !== undefined) out[k] = sortDeep(val);
    }
    return out;
  }
  return v;
}
export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
export const hashObject = (value: unknown) => sha256(canonicalJson(value));

export interface Clock { now(): Date }
export const systemClock: Clock = { now: () => new Date() };

/** Mutable clock for tests. */
export class ManualClock implements Clock {
  constructor(private t: Date = new Date('2026-12-01T00:00:00.000Z')) {}
  now() { return new Date(this.t.getTime()); }
  advance(ms: number) { this.t = new Date(this.t.getTime() + ms); }
  set(d: Date | string) { this.t = new Date(d); }
}

export const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
export const optIso = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : iso(v));
export const optStr = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v));
export const optNum = (v: unknown): number | undefined => (v === null || v === undefined ? undefined : Number(v));
export const json = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;

/** Drop undefined-valued keys (keeps objects JSON/structured-clone friendly). */
export function compact<T extends Record<string, unknown>>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}

/** Offset cursor pagination shared by REST and tRPC list endpoints. */
export interface Page<T> { items: T[]; nextCursor: string | null }
export function paginate<T>(all: T[], cursor: string | undefined, limit = 50): Page<T> {
  const start = cursor ? Math.max(0, Number(Buffer.from(cursor, 'base64url').toString()) || 0) : 0;
  const n = Math.min(Math.max(1, limit), 200);
  const items = all.slice(start, start + n);
  return { items, nextCursor: start + n < all.length ? Buffer.from(String(start + n)).toString('base64url') : null };
}
