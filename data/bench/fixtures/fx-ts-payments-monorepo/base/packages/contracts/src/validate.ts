// Minimal schema/validator toolkit (the repo is dependency-free; this replaces zod).
import { isCurrency } from '../../money/src/index.ts';

export interface Issue { path: string; message: string }
export type Validator<T> = ((value: unknown, path?: string) => Issue[]) & { readonly __type?: T };
export type Result<T> = { ok: true; value: T } | { ok: false; issues: Issue[] };

const issue = (path: string, message: string): Issue[] => [{ path, message }];

export function string(opts: { min?: number; max?: number; pattern?: RegExp } = {}): Validator<string> {
  return (v, p = '$') => {
    if (typeof v !== 'string') return issue(p, 'expected string');
    if (opts.min !== undefined && v.length < opts.min) return issue(p, `expected length >= ${opts.min}`);
    if (opts.max !== undefined && v.length > opts.max) return issue(p, `expected length <= ${opts.max}`);
    if (opts.pattern && !opts.pattern.test(v)) return issue(p, `expected to match ${opts.pattern}`);
    return [];
  };
}

export function integer(opts: { min?: number; max?: number } = {}): Validator<number> {
  return (v, p = '$') => {
    if (typeof v !== 'number' || !Number.isSafeInteger(v)) return issue(p, 'expected safe integer');
    if (opts.min !== undefined && v < opts.min) return issue(p, `expected >= ${opts.min}`);
    if (opts.max !== undefined && v > opts.max) return issue(p, `expected <= ${opts.max}`);
    return [];
  };
}

export function literal<L extends string | number | boolean>(lit: L): Validator<L> {
  return (v, p = '$') => (v === lit ? [] : issue(p, `expected ${JSON.stringify(lit)}`));
}

export function oneOf<L extends string>(values: readonly L[]): Validator<L> {
  return (v, p = '$') => (typeof v === 'string' && (values as readonly string[]).includes(v) ? [] : issue(p, `expected one of ${values.join(', ')}`));
}

export function isoDateTime(): Validator<string> {
  return (v, p = '$') =>
    typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) && !Number.isNaN(Date.parse(v)) ? [] : issue(p, 'expected ISO-8601 UTC date-time');
}

export function currency(): Validator<string> {
  return (v, p = '$') => (isCurrency(v) ? [] : issue(p, 'expected supported ISO-4217 currency'));
}

export function array<T>(item: Validator<T>, opts: { min?: number } = {}): Validator<T[]> {
  return (v, p = '$') => {
    if (!Array.isArray(v)) return issue(p, 'expected array');
    if (opts.min !== undefined && v.length < opts.min) return issue(p, `expected at least ${opts.min} item(s)`);
    return v.flatMap((x, i) => item(x, `${p}[${i}]`));
  };
}

export function optional<T>(inner: Validator<T>): Validator<T | undefined> {
  return (v, p = '$') => (v === undefined ? [] : inner(v, p));
}

export function object<T>(shape: { [K in keyof T]-?: Validator<T[K]> }, opts: { strict?: boolean } = { strict: true }): Validator<T> {
  return (v, p = '$') => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return issue(p, 'expected object');
    const rec = v as Record<string, unknown>;
    const out: Issue[] = [];
    for (const [k, val] of Object.entries(shape) as [string, Validator<unknown>][]) out.push(...val(rec[k], `${p}.${k}`));
    if (opts.strict !== false) for (const k of Object.keys(rec)) if (!(k in shape)) out.push({ path: `${p}.${k}`, message: 'unknown property' });
    return out;
  };
}

export function check<T>(validator: Validator<T>, value: unknown): Result<T> {
  const issues = validator(value);
  return issues.length ? { ok: false, issues } : { ok: true, value: value as T };
}
