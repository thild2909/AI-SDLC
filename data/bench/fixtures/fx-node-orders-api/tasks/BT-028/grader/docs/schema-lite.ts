// Small JSON-Schema (OpenAPI 3.0/3.1 subset) validator for the drift linter. Unknown keywords are ignored.
export type Schema = Record<string, unknown>;

export function resolveRef(doc: Schema, ref: string): Schema {
  if (!ref.startsWith('#/')) throw new Error(`external $ref not supported: ${ref}`);
  let cur: unknown = doc;
  for (const part of ref.slice(2).split('/')) cur = (cur as Record<string, unknown>)?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  if (!cur || typeof cur !== 'object') throw new Error(`unresolvable $ref ${ref}`);
  return cur as Schema;
}

export function deref(doc: Schema, s: Schema): Schema {
  let cur = s;
  for (let i = 0; i < 20 && typeof cur.$ref === 'string'; i++) cur = resolveRef(doc, cur.$ref);
  return cur;
}

const typeOf = (v: unknown): string =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v;

export function validate(doc: Schema, schema: Schema, value: unknown, path = '$'): string[] {
  const s = deref(doc, schema);
  const errs: string[] = [];
  if (s.allOf) for (const sub of s.allOf as Schema[]) errs.push(...validate(doc, sub, value, path));
  if (s.anyOf && !(s.anyOf as Schema[]).some((sub) => validate(doc, sub, value, path).length === 0)) errs.push(`${path}: matches no anyOf branch`);
  if (s.oneOf && (s.oneOf as Schema[]).filter((sub) => validate(doc, sub, value, path).length === 0).length !== 1) errs.push(`${path}: must match exactly one oneOf branch`);
  if (s.type !== undefined) {
    const types = (Array.isArray(s.type) ? s.type : [s.type]) as string[];
    if (s.nullable === true) types.push('null');
    const t = typeOf(value);
    if (!types.includes(t) && !(t === 'integer' && types.includes('number'))) return [...errs, `${path}: expected ${types.join('|')}, got ${t}`];
  }
  if (s.enum && !(s.enum as unknown[]).some((e) => JSON.stringify(e) === JSON.stringify(value))) errs.push(`${path}: not in enum`);
  if ('const' in s && JSON.stringify(s.const) !== JSON.stringify(value)) errs.push(`${path}: not const`);
  if (typeof value === 'string') {
    if (typeof s.pattern === 'string' && !new RegExp(s.pattern).test(value)) errs.push(`${path}: does not match ${s.pattern}`);
    if (typeof s.minLength === 'number' && value.length < s.minLength) errs.push(`${path}: shorter than ${s.minLength}`);
  }
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum) errs.push(`${path}: < minimum`);
    if (typeof s.maximum === 'number' && value > s.maximum) errs.push(`${path}: > maximum`);
  }
  if (Array.isArray(value) && s.items) value.forEach((v, i) => errs.push(...validate(doc, s.items as Schema, v, `${path}[${i}]`)));
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (s.properties ?? {}) as Record<string, Schema>;
    for (const r of (s.required ?? []) as string[]) if (!(r in obj)) errs.push(`${path}.${r}: required`);
    for (const [k, v] of Object.entries(obj)) {
      if (props[k]) errs.push(...validate(doc, props[k], v, `${path}.${k}`));
      else if (s.additionalProperties === false) errs.push(`${path}.${k}: not allowed`);
      else if (s.additionalProperties && typeof s.additionalProperties === 'object') errs.push(...validate(doc, s.additionalProperties as Schema, v, `${path}.${k}`));
    }
  }
  return errs;
}
