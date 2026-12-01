/**
 * Minimal JSON Schema validator for the target-configuration schemas stored in `deploy.target_schemas`.
 * Supported keywords (draft 2020-12 subset): type, properties, required, additionalProperties (bool | schema),
 * items, enum, minimum, maximum, minLength, maxLength, minItems, maxItems, pattern. Unknown keywords are rejected
 * when the schema is loaded, so a schema can never silently validate less than it claims.
 */
export type JsonSchema = {
  type?: 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean';
  properties?: Record<string, JsonSchema>; required?: string[]; additionalProperties?: boolean | JsonSchema; items?: JsonSchema;
  enum?: unknown[]; minimum?: number; maximum?: number; minLength?: number; maxLength?: number; minItems?: number; maxItems?: number; pattern?: string;
};

const KNOWN = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern', '$schema', 'description', 'title']);

/** Throws when the schema uses keywords this validator does not implement. */
export function assertSupportedSchema(s: unknown, path = '#'): asserts s is JsonSchema {
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(`${path}: schema must be an object`);
  for (const k of Object.keys(s)) if (!KNOWN.has(k)) throw new Error(`${path}: unsupported schema keyword '${k}'`);
  const o = s as JsonSchema;
  for (const [k, v] of Object.entries(o.properties ?? {})) assertSupportedSchema(v, `${path}/properties/${k}`);
  if (o.items) assertSupportedSchema(o.items, `${path}/items`);
  if (o.additionalProperties && typeof o.additionalProperties === 'object') assertSupportedSchema(o.additionalProperties, `${path}/additionalProperties`);
}

const typeOf = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** Returns human-readable errors (`config.command: …`); empty ⇒ valid. */
export function validateJson(schema: JsonSchema, value: unknown, path = 'config'): string[] {
  const errors: string[] = [];
  const t = schema.type;
  if (t) {
    const actual = typeOf(value);
    const ok = t === 'integer' ? typeof value === 'number' && Number.isInteger(value) : t === 'number' ? typeof value === 'number' && Number.isFinite(value) : actual === t;
    if (!ok) return [`${path}: expected ${t}, got ${actual}`];
  }
  if (schema.enum && !schema.enum.some((e) => e === value)) errors.push(`${path}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: must be ≥ ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: must be ≤ ${schema.maximum}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: must have at least ${schema.minLength} character(s)`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: must have at most ${schema.maxLength} character(s)`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${path}: must match ${schema.pattern}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: needs at least ${schema.minItems} item(s)`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: allows at most ${schema.maxItems} item(s)`);
    if (schema.items) value.forEach((v, i) => errors.push(...validateJson(schema.items!, v, `${path}[${i}]`)));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    for (const r of schema.required ?? []) if (o[r] === undefined) errors.push(`${path}.${r}: is required`);
    for (const [k, v] of Object.entries(o)) {
      const ps = schema.properties?.[k];
      if (ps) errors.push(...validateJson(ps, v, `${path}.${k}`));
      else if (schema.additionalProperties === false) errors.push(`${path}.${k}: is not allowed`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') errors.push(...validateJson(schema.additionalProperties, v, `${path}.${k}`));
    }
  }
  return errors;
}
