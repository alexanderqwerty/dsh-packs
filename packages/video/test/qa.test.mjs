import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry } from '../lib/core/registry.js';
import { requireRegistry, normalizeObservation, checkQa, writeObservation } from '../lib/core/qa.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'contracts');
const schemaPath = join(FIXTURES, 'schemas', 'registry.v2.schema.json');
const examplePath = join(FIXTURES, 'examples', 'registry.synthetic.json');

async function readExample() {
  return JSON.parse(await readFile(examplePath, 'utf8'));
}

test('requireRegistry gives a clear error for a missing registry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-video-registry-'));
  const registry = await loadRegistry(join(dir, 'missing.json'), schemaPath);
  assert.throws(() => requireRegistry(registry), /реестр не найден по пути/);
});

test('normalizeObservation fills safe defaults', async () => {
  const registry = await loadRegistry(examplePath, schemaPath);
  const checkId = registry.doc.checks[0].id;
  const obs = normalizeObservation({ check_id: checkId, video: 'sample-video', version: 'v1', observation: 'Synthetic note' }, registry.doc);
  assert.equal(obs.status, 'open');
  assert.deepEqual(obs.evidence, []);
  assert.equal(obs.source.session, 'dsh-video');
  assert.ok(obs.id.startsWith('OBS-' + checkId + '-'));
});

test('normalizeObservation rejects an unknown check and empty fields', async () => {
  const registry = await loadRegistry(examplePath, schemaPath);
  assert.throws(() => normalizeObservation({ check_id: 'NO-SUCH', video: 'sample', version: 'v1', observation: 'note' }, registry.doc), /не объявлена/);
  const checkId = registry.doc.checks[0].id;
  assert.throws(() => normalizeObservation({ check_id: checkId, video: 'sample', version: 'v1' }, registry.doc), /нужен observation/);
});

test('checkQa rejects verified status without evidence', async () => {
  const registry = await loadRegistry(examplePath, schemaPath);
  const doc = await readExample();
  doc.observations[0].status = 'verified';
  doc.observations[0].evidence = [];
  const result = checkQa({ ...registry, doc });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.message.includes('verified')));
});

test('writeObservation writes a valid registry atomically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-video-qa-'));
  const target = join(dir, 'registry.json');
  await cp(examplePath, target);
  const registry = await loadRegistry(target, schemaPath);
  const checkId = registry.doc.checks[0].id;
  const written = await writeObservation(registry, {
    check_id: checkId, video: 'sample-video', version: 'v1', observation: 'Synthetic observation',
    timecode: '00:01', cause: null, prevention: null, status: 'open', evidence: [],
    source: { session: 'synthetic-test', date: '2026-01-01' },
  });
  assert.ok(written.observation.id);
  const reread = await loadRegistry(target, schemaPath);
  assert.equal(reread.ok, true, JSON.stringify(reread.errors));
  assert.ok(reread.doc.observations.some((o) => o.id === written.observation.id));
  assert.equal(reread.doc.observations.length, registry.doc.observations.length + 1);
});
