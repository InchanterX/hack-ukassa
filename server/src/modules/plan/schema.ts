import { Ajv2020 } from 'ajv/dist/2020.js';
/** Conservative schema proof: unsupported constructs cannot authorize effects. */
export type Schema = Record<string, any>;
export type Tick = () => void;
export class ProofError extends Error {}
const own = (o: object, k: string) => Object.hasOwn(o, k);
export function pointer(root: any, path: string): any {
  if (!/^(\/([^~/]|~[01])*)*$/.test(path)) throw new ProofError('Invalid JSON Pointer');
  for (const token of path === '' ? [] : path.slice(1).split('/')) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!root || typeof root !== 'object' || !own(root, key)) throw new ProofError('Unknown reference field');
    root = root[key];
  }
  return root;
}
const allowed = new Set(['$ref', '$schema', '$id', '$defs', 'definitions', 'type', 'properties', 'required',
  'additionalProperties', 'items', 'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties',
  'minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'multipleOf', 'enum', 'const', 'oneOf', 'anyOf', 'allOf', 'if', 'then', 'else', 'title', 'description',
  'default', 'examples', 'example', 'deprecated', 'readOnly', 'writeOnly']);
const meta = new Ajv2020({ strict: false, logger: false, validateFormats: false });
export function resolve(schema: any, document: any, tick: Tick): Schema {
  const result = resolveSchema(schema, document, tick);
  tick();
  if (!meta.validateSchema(result)) throw new ProofError('Malformed source JSON Schema');
  return result;
}
function resolveSchema(schema: any, document: any, tick: Tick, trail: string[] = []): Schema {
  tick();
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new ProofError('Unprovable schema');
  for (const k of Object.keys(schema)) if (!allowed.has(k)) throw new ProofError('Unsupported schema keyword');
  if (schema.oneOf && schema.anyOf) throw new ProofError('Conjoined unions are unsupported');
  if (schema.$ref !== undefined) {
    if (typeof schema.$ref !== 'string' || !schema.$ref.startsWith('#/')) throw new ProofError('Only local schema references are supported');
    if (trail.includes(schema.$ref)) throw new ProofError('Cyclic schema reference');
    if (Object.keys(schema).some(k => !['$ref', 'description', 'title'].includes(k))) throw new ProofError('Schema reference siblings are unsupported');
    return resolveSchema(pointer(document, schema.$ref.slice(1)), document, tick, [...trail, schema.$ref]);
  }
  const result = { ...schema };
  if (schema.properties) result.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, resolveSchema(v, document, tick, trail)]));
  if (schema.items) result.items = resolveSchema(schema.items, document, tick, trail);
  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') result.additionalProperties = resolveSchema(schema.additionalProperties, document, tick, trail);
  for (const key of ['oneOf', 'anyOf', 'allOf']) if (schema[key]) result[key] = schema[key].map((s: Schema) => resolveSchema(s, document, tick, trail));
  for (const key of ['if', 'then', 'else']) if (schema[key]) result[key] = resolveSchema(schema[key], document, tick, trail);
  return result;
}
export function finite(s: Schema): any[] | undefined { return own(s, 'const') ? [s.const] : s.enum; }
function merge(a: Schema, b: Schema): Schema {
  const out = { ...a, ...b };
  const annotations = new Set(['title', 'description', 'default', 'examples', 'example', 'deprecated', 'readOnly', 'writeOnly']);
  const merged = new Set(['type', 'properties', 'required', 'enum', 'const', 'additionalProperties', 'items']);
  const minima = new Set(['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties']);
  const maxima = new Set(['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties']);
  for (const k of Object.keys(a)) if (own(b, k) && JSON.stringify(a[k]) !== JSON.stringify(b[k]) && !annotations.has(k) && !merged.has(k)) {
    if (minima.has(k)) out[k] = Math.max(a[k], b[k]);
    else if (maxima.has(k)) out[k] = Math.min(a[k], b[k]);
    else if (k === 'uniqueItems') out[k] = a[k] || b[k];
    else throw new ProofError('Unsupported intersected schema constraints');
  }
  if (a.type && b.type && JSON.stringify(a.type) !== JSON.stringify(b.type)) throw new ProofError('Conflicting schema types');
  for (const [closed, other] of [[a, b], [b, a]]) if (closed.additionalProperties === false && Object.keys(other.properties ?? {}).some(k => !own(closed.properties ?? {}, k))) throw new ProofError('AllOf introduces fields forbidden by a closed schema');
  if (a.properties || b.properties) {
    out.properties = { ...a.properties };
    for (const [k, s] of Object.entries(b.properties ?? {})) {
      Object.defineProperty(out.properties, k, { value: own(out.properties, k) ? merge(out.properties[k], s as Schema) : s, enumerable: true, writable: true, configurable: true });
    }
  }
  for (const k of ['additionalProperties', 'items']) {
    if (a[k] !== undefined && b[k] !== undefined) {
      if (a[k] === false || b[k] === false) out[k] = false;
      else if (a[k] === true) out[k] = b[k];
      else if (b[k] === true) out[k] = a[k];
      else out[k] = merge(a[k], b[k]);
    }
  }
  out.required = [...new Set([...(a.required ?? []), ...(b.required ?? [])])];
  if (finite(a) && finite(b)) {
    out.enum = finite(a)!.filter(v => finite(b)!.includes(v)); delete out.const;
    if (!out.enum.length) throw new ProofError('Impossible schema branch');
  }
  return out;
}
/** Expand finite variants while retaining outcome/reservation correlation. */
export function variants(schema: Schema, tick: Tick): Schema[] {
  tick();
  const { oneOf, anyOf, allOf, if: condition, then, else: otherwise, ...base } = schema;
  const groups: Schema[][] | undefined = oneOf?.map((s: Schema) => variants(merge(base, s), tick));
  if (groups && groups.reduce((n, group) => n + group.length, 0) > 128) throw new ProofError('Schema branch limit exceeded');
  if (groups) for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) {
    tick();
    if (!groups[i].every(a => groups[j].every(b => disjoint(a, b, tick)))) throw new ProofError('OneOf branch exclusivity is not proven');
  }
  let result: Schema[] = groups ? groups.flat() : anyOf ? anyOf.flatMap((s: Schema) => variants(merge(base, s), tick)) : [base];
  const clauses = [...(condition ? [{ if: condition, then: then ?? {}, else: otherwise ?? {} }] : []), ...(allOf ?? [])];
  for (const clause of clauses) {
    tick();
    if (clause.if) {
      const entries = Object.entries(clause.if.properties ?? {});
      if (entries.length !== 1 || Object.keys(clause.if).some(k => k !== 'properties')) throw new ProofError('Unsupported schema condition');
      const [key, condition] = entries[0] as [string, Schema];
      if (!own(condition, 'const')) throw new ProofError('Only finite const conditions supported');
      // Selecting by const alone is sound only when it is the entire condition.
      // A sibling constraint can make it false and select a different branch.
      if (Object.keys(condition).some(k => k !== 'const')) throw new ProofError('Unsupported condition discriminator constraints');
      result = result.flatMap(s => {
        if (!(s.required ?? []).includes(key)) throw new ProofError('Optional condition is unprovable');
        const values = finite(s.properties?.[key] ?? {});
        if (!values) throw new ProofError('Condition discriminator must be finite');
        return values.map(value => merge(merge(s, { properties: { [key]: { const: value } } }), value === condition.const ? clause.then ?? {} : clause.else ?? {}));
      });
    } else result = result.flatMap(s => variants(clause, tick).map(v => merge(s, v)));
  }
  for (const key of Object.keys(base.properties ?? {})) {
    result = result.flatMap(s => variants(s.properties[key], tick).map(v => ({ ...s, properties: { ...s.properties, [key]: v } })));
    if (result.length > 128) throw new ProofError('Schema branch limit exceeded');
  }
  if (result.length > 128) throw new ProofError('Schema branch limit exceeded');
  return result;
}
function disjoint(a: Schema, b: Schema, tick: Tick): boolean {
  const scalar = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
  const separated = (x: Schema, y: Schema) => {
    const xv = finite(x), yv = finite(y);
    if (!xv?.length || !yv?.length) return false;
    const values = new Set<unknown>();
    for (const v of yv) { tick(); if (!scalar(v)) return false; values.add(v); }
    for (const v of xv) { tick(); if (!scalar(v) || values.has(v)) return false; }
    return true;
  };
  if (separated(a, b)) return true;
  try {
    const at = types(a).map(t => t === 'integer' ? 'number' : t), bt = types(b).map(t => t === 'integer' ? 'number' : t);
    if (!at.some(t => bt.includes(t))) return true;
    if (at.length === 1 && at[0] === 'object' && bt.length === 1 && bt[0] === 'object') {
      return (a.required ?? []).some((k: string) => { tick(); return (b.required ?? []).includes(k) && own(a.properties ?? {}, k) && own(b.properties ?? {}, k) && separated(a.properties[k], b.properties[k]); });
    }
  } catch (error) { if (!(error instanceof ProofError)) throw error; }
  return false;
}
function types(s: Schema): string[] {
  if (s.type) return Array.isArray(s.type) ? s.type : [s.type];
  const values = finite(s);
  if (values) return [...new Set(values.map(v => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' && Number.isInteger(v) ? 'integer' : typeof v))];
  if (s.properties) return ['object'];
  throw new ProofError('Missing provable type');
}
export function atSchema(schema: Schema, path: string): Schema {
  if (!/^(\/([^~/]|~[01])*)*$/.test(path)) throw new ProofError('Invalid JSON Pointer');
  for (const token of path === '' ? [] : path.slice(1).split('/')) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if (types(schema).length !== 1 || types(schema)[0] !== 'object' || !own(schema.properties ?? {}, key)) throw new ProofError('Unknown or non-object reference field');
    if (!(schema.required ?? []).includes(key)) throw new ProofError('Reference field is not guaranteed present');
    schema = schema.properties[key];
  }
  return schema;
}
/** Prove every value represented by source satisfies target, or fail closed. */
export function compatible(source: Schema, target: Schema, tick: Tick): void {
  for (const s of variants(source, tick)) {
    const targets = variants(target, tick);
    if (!targets.some(t => { try { simpleCompatible(s, t, tick); return true; } catch (e) { if (!(e instanceof ProofError)) throw e; return false; } })) throw new ProofError('Incompatible type, fields or constraints');
  }
}
function simpleCompatible(s: Schema, t: Schema, tick: Tick): void {
  tick();
  if (Object.keys(t).every(k => ['title', 'description', 'default', 'examples', 'example'].includes(k))) return;
  // Literal values carry finite schemas; their constraints still require proof.
  const st = types(s), tt = types(t);
  if (st.some(v => !tt.includes(v) && !(v === 'integer' && tt.includes('number')))) throw new ProofError('Incompatible type');
  const sv = finite(s), tv = finite(t);
  if (tv) {
    if (!sv) throw new ProofError('Unproven enum mapping');
    const values = new Set(tv.map(v => { tick(); return JSON.stringify(v); }));
    for (const v of sv) { tick(); if (!values.has(JSON.stringify(v))) throw new ProofError('Unproven enum mapping'); }
  }
  for (const key of ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties']) if (t[key] !== undefined && (s[key] === undefined || s[key] < t[key])) {
    if (!sv || sv.some(v => key === 'minimum' ? v < t[key] : key === 'exclusiveMinimum' ? v <= t[key] : (typeof v === 'string' || Array.isArray(v)) ? v.length < t[key] : Object.keys(v).length < t[key])) throw new ProofError('Unproven minimum');
  }
  for (const key of ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties']) if (t[key] !== undefined && (s[key] === undefined || s[key] > t[key])) {
    if (!sv || sv.some(v => key === 'maximum' ? v > t[key] : key === 'exclusiveMaximum' ? v >= t[key] : (typeof v === 'string' || Array.isArray(v)) ? v.length > t[key] : Object.keys(v).length > t[key])) throw new ProofError('Unproven maximum');
  }
  for (const key of ['pattern', 'format', 'multipleOf', 'uniqueItems']) if (t[key] !== undefined && s[key] !== t[key]) {
    if (key !== 'pattern' || !['^(0|[1-9][0-9]*)$', '^[A-Z]{3}$'].includes(t.pattern) || !sv || sv.some(v => typeof v !== 'string' || !new RegExp(t.pattern, 'u').test(v))) throw new ProofError('Unproven constraint');
  }
  if (st.includes('object')) {
    for (const k of t.required ?? []) if (!(s.required ?? []).includes(k) || !Object.hasOwn(s.properties ?? {}, k)) throw new ProofError('Missing required field schema');
    for (const [k, v] of Object.entries(s.properties ?? {})) {
      const dest = Object.hasOwn(t.properties ?? {}, k) ? t.properties[k] : t.additionalProperties;
      if (dest === false || dest === undefined && t.additionalProperties === false) throw new ProofError('Unknown field');
      if (dest && typeof dest === 'object') compatible(v as Schema, dest, tick);
    }
    if (s.additionalProperties !== false) {
      for (const [k, dest] of Object.entries(t.properties ?? {})) if (!own(s.properties ?? {}, k)) {
        if (!s.additionalProperties || s.additionalProperties === true) throw new ProofError('Unproven optional field type');
        compatible(s.additionalProperties, dest as Schema, tick);
      }
    }
    if (t.additionalProperties === false && s.additionalProperties !== false) throw new ProofError('Unknown additional fields');
    if (t.additionalProperties && typeof t.additionalProperties === 'object' && s.additionalProperties !== false) {
      if (!s.additionalProperties || s.additionalProperties === true) throw new ProofError('Unproven additional fields');
      compatible(s.additionalProperties, t.additionalProperties, tick);
    }
  }
  if (st.includes('array')) {
    if (!s.items || !t.items) throw new ProofError('Unproven array items');
    compatible(s.items, t.items, tick);
  }
}
export function literalSchema(value: any): Schema {
  if (value === null) return { type: 'null', const: null };
  if (Array.isArray(value)) {
    return { type: 'array', const: value, minItems: value.length, maxItems: value.length,
      items: value.length ? { anyOf: value.map(literalSchema) } : { type: 'null' } };
  }
  if (typeof value === 'object') return { type: 'object', additionalProperties: false, properties: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, literalSchema(v)])), required: Object.keys(value), const: value };
  return { type: typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value, const: value };
}
