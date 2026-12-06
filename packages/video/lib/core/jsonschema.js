/**
 * Small JSON Schema (2020-12 subset) validator.
 * Supports a practical contract subset: $ref to #/$defs/*,
 * type, required, properties, additionalProperties, items, enum, const, pattern,
 * minLength, minItems, oneOf. Unknown keywords are ignored on purpose.
 */

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value; // string | number | boolean | object
}

function matchesType(value, type) {
  const actual = typeOf(value);
  if (type === 'number') return actual === 'number' || actual === 'integer';
  return actual === type;
}

function resolveRef(ref, root) {
  if (!ref.startsWith('#/')) throw new Error(`unsupported $ref ${ref}`);
  let node = root;
  for (const part of ref.slice(2).split('/')) {
    node = node?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  if (node === undefined) throw new Error(`unresolvable $ref ${ref}`);
  return node;
}

function check(schema, value, root, path, errors) {
  if (schema === true || schema === undefined) return;
  if (schema.$ref !== undefined) {
    check(resolveRef(schema.$ref, root), value, root, path, errors);
    return;
  }
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    errors.push({ path: path || '/', message: `must equal ${JSON.stringify(schema.const)}` });
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push({ path: path || '/', message: `must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}` });
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push({ path: path || '/', message: `must be ${types.join('|')}, got ${typeOf(value)}` });
      return;
    }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push({ path: path || '/', message: `must be at least ${schema.minLength} characters` });
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
      errors.push({ path: path || '/', message: `must match ${schema.pattern}` });
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push({ path: path || '/', message: `must have at least ${schema.minItems} items` });
    }
    if (schema.items !== undefined) {
      value.forEach((item, i) => check(schema.items, item, root, `${path}/${i}`, errors));
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push({ path: `${path}/${key}`, message: 'is required' });
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (key in value) check(sub, value[key], root, `${path}/${key}`, errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in (schema.properties ?? {}))) {
          errors.push({ path: `${path}/${key}`, message: 'is not allowed' });
        }
      }
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((sub) => {
      const inner = [];
      check(sub, value, root, path, inner);
      return inner.length === 0;
    });
    if (matches.length !== 1) errors.push({ path: path || '/', message: 'must match exactly one variant' });
  }
}

/** @returns {{ok: boolean, errors: Array<{path: string, message: string}>}} */
export function validateSchema(schema, value) {
  const errors = [];
  check(schema, value, schema, '', errors);
  return { ok: errors.length === 0, errors };
}
