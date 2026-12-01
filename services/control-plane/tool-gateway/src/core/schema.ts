/**
 * Tool input schemas. Typed tools declare a zod schema (code, not YAML); tools discovered at runtime (MCP) carry a
 * JSON Schema that is validated with a small, dependency-free validator. Both expose the JSON Schema for the catalog.
 * "Validate before any side effect" (Agent Reach).
 */
import { z } from 'zod/v4';

export type JsonSchema = Record<string, unknown>;
export type ValidationResult = { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] };

export interface InputSchema {
  readonly kind: 'zod' | 'json';
  jsonSchema(): JsonSchema;
  validate(value: unknown): ValidationResult;
}

export function zodInput(schema: z.ZodType<Record<string, unknown>>): InputSchema {
  let cached: JsonSchema | undefined;
  return {
    kind: 'zod',
    jsonSchema() {
      if (!cached) {
        const js = z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' }) as JsonSchema;
        delete js['$schema'];
        cached = js;
      }
      return cached;
    },
    validate(value) {
      const r = schema.safeParse(value);
      if (r.success) return { ok: true, value: r.data };
      return { ok: false, errors: r.error.issues.map((i) => `$${i.path.length ? '.' + i.path.join('.') : ''}: ${i.message}`) };
    },
  };
}

export function jsonSchemaInput(schema: JsonSchema): InputSchema {
  return {
    kind: 'json',
    jsonSchema: () => schema,
    validate(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, errors: ['$: expected object'] };
      const errors = validateJsonSchema(schema, value);
      return errors.length ? { ok: false, errors } : { ok: true, value: value as Record<string, unknown> };
    },
  };
}

const typeOf = (v: unknown): string => {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
};
const typeMatches = (v: unknown, t: string): boolean => {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  return actual === t;
};
const deepEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Minimal JSON-Schema (draft 7 subset) validator — enough for MCP tool input schemas. */
export function validateJsonSchema(schema: JsonSchema, value: unknown, path = '$', depth = 0): string[] {
  if (depth > 32) return [`${path}: schema nesting too deep`];
  const errs: string[] = [];
  const t = schema['type'];
  if (t !== undefined) {
    const types = Array.isArray(t) ? (t as string[]) : [t as string];
    if (!types.some((x) => typeMatches(value, x))) return [`${path}: expected ${types.join('|')}, got ${typeOf(value)}`];
  }
  if (Array.isArray(schema['enum']) && !(schema['enum'] as unknown[]).some((e) => deepEqual(e, value))) errs.push(`${path}: not one of ${JSON.stringify(schema['enum'])}`);
  if ('const' in schema && !deepEqual(schema['const'], value)) errs.push(`${path}: must equal ${JSON.stringify(schema['const'])}`);
  if (Array.isArray(schema['anyOf'])) {
    const ok = (schema['anyOf'] as JsonSchema[]).some((s) => validateJsonSchema(s, value, path, depth + 1).length === 0);
    if (!ok) errs.push(`${path}: does not match anyOf`);
  }
  if (typeof value === 'string') {
    if (typeof schema['minLength'] === 'number' && value.length < schema['minLength']) errs.push(`${path}: shorter than ${schema['minLength']}`);
    if (typeof schema['maxLength'] === 'number' && value.length > schema['maxLength']) errs.push(`${path}: longer than ${schema['maxLength']}`);
    if (typeof schema['pattern'] === 'string') {
      let re: RegExp | undefined;
      try { re = new RegExp(schema['pattern']); } catch { errs.push(`${path}: invalid pattern in schema`); }
      if (re && !re.test(value)) errs.push(`${path}: does not match ${schema['pattern']}`);
    }
  }
  if (typeof value === 'number') {
    if (typeof schema['minimum'] === 'number' && value < schema['minimum']) errs.push(`${path}: < ${schema['minimum']}`);
    if (typeof schema['maximum'] === 'number' && value > schema['maximum']) errs.push(`${path}: > ${schema['maximum']}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema['minItems'] === 'number' && value.length < schema['minItems']) errs.push(`${path}: fewer than ${schema['minItems']} items`);
    if (typeof schema['maxItems'] === 'number' && value.length > schema['maxItems']) errs.push(`${path}: more than ${schema['maxItems']} items`);
    const items = schema['items'];
    if (items && typeof items === 'object' && !Array.isArray(items)) value.forEach((v, i) => errs.push(...validateJsonSchema(items as JsonSchema, v, `${path}[${i}]`, depth + 1)));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema['properties'] ?? {}) as Record<string, JsonSchema>;
    for (const r of (schema['required'] as string[] | undefined) ?? []) if (!Object.hasOwn(obj, r)) errs.push(`${path}.${r}: required`);
    for (const [k, v] of Object.entries(obj)) {
      if (Object.hasOwn(props, k)) errs.push(...validateJsonSchema(props[k]!, v, `${path}.${k}`, depth + 1));
      else if (schema['additionalProperties'] === false) errs.push(`${path}.${k}: unexpected property`);
      else if (schema['additionalProperties'] && typeof schema['additionalProperties'] === 'object') {
        errs.push(...validateJsonSchema(schema['additionalProperties'] as JsonSchema, v, `${path}.${k}`, depth + 1));
      }
    }
  }
  return errs;
}
