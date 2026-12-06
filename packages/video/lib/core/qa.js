import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './util.js';
import { nextObservationId, checkCanAccept, validateRegistryDoc } from './registry.js';

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** Require a loaded registry or fail with an explicit path. */
export function requireRegistry(registry) {
  if (!registry?.exists || !registry.doc) {
    throw new Error(`реестр не найден по пути ${registry?.path ?? 'неизвестно'}; пустой реестр не создаётся`);
  }
  if (!registry.ok) {
    throw new Error(`реестр ${registry.path} невалиден: ${registry.errors.slice(0, 5).map((e) => `${e.path}: ${e.message}`).join('; ')}`);
  }
  return registry.doc;
}

/** Build the QA checklist: checks, expected evidence and open observations. */
export function prepareQa(doc, { video = null, version = null } = {}) {
  const observations = (doc.observations ?? []).filter((o) => (!video || o.video === video) && (!version || o.version === version));
  const checks = (doc.checks ?? []).map((c) => ({
    id: c.id,
    condition: c.condition,
    evidence_expected: c.evidence_expected,
    open: observations.filter((o) => o.check_id === c.id && o.status === 'open').length,
    verified: observations.filter((o) => o.check_id === c.id && o.status === 'verified').length,
  }));
  return {
    video,
    version,
    checks,
    openObservations: observations.filter((o) => o.status === 'open'),
    counts: { checks: checks.length, open: observations.filter((o) => o.status === 'open').length },
  };
}

/** Append one draft observation as JSONL next to the project; never touches the registry. */
export async function recordDraft(projectDir, payload) {
  const dir = join(projectDir, 'qa');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'observations.draft.jsonl');
  await appendFile(path, JSON.stringify({ at: new Date().toISOString(), ...payload }) + '\n', 'utf8');
  return { path, bytes: Buffer.byteLength(JSON.stringify(payload)) };
}

/** Normalize an observation, filling only fields with safe defaults. */
export function normalizeObservation(input, doc) {
  if (!input || typeof input !== 'object') throw new Error('нужно observation — объект с полями наблюдения');
  const checkId = input.check_id ?? input.checkId;
  if (!checkId) throw new Error('нужен check_id');
  const accept = checkCanAccept(doc, checkId);
  if (!accept.ok) throw new Error(accept.reason);
  const observation = {
    id: input.id || nextObservationId(doc, checkId),
    check_id: checkId,
    video: String(input.video ?? '').trim(),
    version: String(input.version ?? '').trim(),
    timecode: input.timecode ?? null,
    observation: String(input.observation ?? '').trim(),
    cause: input.cause ?? null,
    prevention: input.prevention ?? null,
    status: input.status ?? 'open',
    evidence: Array.isArray(input.evidence) ? input.evidence : [],
    source: {
      session: String(input.source?.session ?? input.session ?? 'dsh-video'),
      date: String(input.source?.date ?? input.date ?? today()),
      ...(input.source?.thread_title ? { thread_title: input.source.thread_title } : {}),
    },
  };
  if (!observation.video) throw new Error('нужен video');
  if (!observation.version) throw new Error('нужен version (vN или unversioned)');
  if (!observation.observation) throw new Error('нужен observation');
  return observation;
}

/** Validate a registry plus the evidence rules the schema cannot express. */
export function checkQa(registry) {
  const doc = requireRegistry(registry);
  const validation = validateRegistryDoc(doc, registry.schema);
  const errors = [...validation.errors];
  for (const [i, o] of (doc.observations ?? []).entries()) {
    if (o.status === 'verified' && (o.evidence ?? []).length === 0) {
      errors.push({ path: `/observations/${i}/evidence`, message: 'status verified требует свидетельство' });
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    counts: {
      checks: (doc.checks ?? []).length,
      observations: (doc.observations ?? []).length,
      open: (doc.observations ?? []).filter((o) => o.status === 'open').length,
      fixed: (doc.observations ?? []).filter((o) => o.status === 'fixed').length,
      verified: (doc.observations ?? []).filter((o) => o.status === 'verified').length,
    },
  };
}

/** Append a validated observation and write the registry atomically. */
export async function writeObservation(registry, input) {
  const doc = requireRegistry(registry);
  const observation = normalizeObservation(input, doc);
  const next = { ...doc, observations: [...doc.observations, observation] };
  const validation = validateRegistryDoc(next, registry.schema);
  if (!validation.ok) {
    throw new Error(`наблюдение не прошло валидацию: ${validation.errors.slice(0, 5).map((e) => `${e.path}: ${e.message}`).join('; ')}`);
  }
  await writeJsonAtomic(registry.path, next);
  return { observation, counts: checkQa({ ...registry, doc: next }).counts };
}

export async function readRegistryFile(path) {
  return readJson(path);
}
