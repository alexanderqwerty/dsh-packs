import { readFile } from 'node:fs/promises';
import { validateSchema } from './jsonschema.js';

export const STATUSES = ['open', 'fixed', 'verified'];

/** Load a v2 registry document and its schema; missing file is an explicit state, not an empty registry. */
export async function loadRegistry(registryPath, schemaPath) {
  const schema = JSON.parse(await readFile(schemaPath, 'utf8'));
  let doc;
  try {
    doc = JSON.parse(await readFile(registryPath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { path: registryPath, exists: false, doc: null, schema, ok: false, errors: [{ path: '/', message: `реестр не найден по пути ${registryPath}` }] };
    }
    return { path: registryPath, exists: true, doc: null, schema, ok: false, errors: [{ path: '/', message: `реестр не разобран: ${error.message}` }] };
  }
  const result = validateSchema(schema, doc);
  return { path: registryPath, exists: true, doc, schema, ok: result.ok, errors: result.errors };
}

/** Validate an in-memory registry against a schema. */
export function validateRegistryDoc(doc, schema) {
  const base = validateSchema(schema, doc);
  const errors = [...base.errors];
  const checkIds = new Set();
  for (const [i, c] of (doc.checks ?? []).entries()) {
    if (checkIds.has(c.id)) errors.push({ path: `/checks/${i}/id`, message: `duplicate check id ${c.id}` });
    checkIds.add(c.id);
  }
  const ids = new Set();
  for (const [i, o] of (doc.observations ?? []).entries()) {
    if (ids.has(o.id)) errors.push({ path: `/observations/${i}/id`, message: `duplicate observation id ${o.id}` });
    ids.add(o.id);
    if (!checkIds.has(o.check_id)) {
      errors.push({ path: `/observations/${i}/check_id`, message: `unknown check_id ${o.check_id}` });
    }
  }
  return { ok: errors.length === 0, errors };
}

export function countByStatus(observations) {
  const counts = { open: 0, fixed: 0, verified: 0 };
  for (const o of observations) counts[o.status in counts ? o.status : 'open'] += 1;
  return { ...counts, total: observations.length };
}

/** Checks with per-status counts and the open observations that point at them. */
export function summarizeChecks(doc) {
  return (doc.checks ?? []).map((c) => {
    const obs = (doc.observations ?? []).filter((o) => o.check_id === c.id);
    const statusOf = (o) => (o.status === 'fixed' || o.status === 'verified' ? o.status : 'open');
    return {
      id: c.id,
      condition: c.condition,
      evidence_expected: c.evidence_expected,
      scope: c.scope ?? 'курс',
      observations: obs.length,
      open: obs.filter((o) => statusOf(o) === 'open').length,
      fixed: obs.filter((o) => statusOf(o) === 'fixed').length,
      verified: obs.filter((o) => statusOf(o) === 'verified').length,
    };
  });
}

/** Next free observation id for a check, e.g. OBS-PO-STYLE-03. */
export function nextObservationId(doc, checkId) {
  const prefix = `OBS-${checkId}-`;
  let max = 0;
  for (const o of doc.observations ?? []) {
    if (!o.id?.startsWith(prefix)) continue;
    const n = Number(o.id.slice(prefix.length));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(2, '0')}`;
}

/** Decide whether a registry can accept a new observation for a check. */
export function checkCanAccept(doc, checkId) {
  if (!(doc.checks ?? []).some((c) => c.id === checkId)) {
    return { ok: false, reason: `проверка ${checkId} не объявлена в checks` };
  }
  return { ok: true };
}
