import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSchema } from '../lib/core/jsonschema.js';
import { loadRegistry, validateRegistryDoc, summarizeChecks, nextObservationId } from '../lib/core/registry.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'contracts');
const schema = JSON.parse(await readFile(join(FIXTURES, 'schemas', 'registry.v2.schema.json'), 'utf8'));
const example = JSON.parse(await readFile(join(FIXTURES, 'examples', 'registry.synthetic.json'), 'utf8'));
const projectSchema = JSON.parse(await readFile(join(FIXTURES, 'schemas', 'project.v1.schema.json'), 'utf8'));
const project = JSON.parse(await readFile(join(FIXTURES, 'examples', 'project.synthetic.json'), 'utf8'));

test('synthetic registry v2 validates and is internally consistent', () => {
  const result = validateRegistryDoc(example, schema);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.ok(example.observations.length > 0);
});

test('invalid status is rejected', () => {
  const broken = structuredClone(example);
  broken.observations[0].status = 'done';
  const result = validateRegistryDoc(broken, schema);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.path.endsWith('/status')));
});

test('unknown check_id is rejected', () => {
  const broken = structuredClone(example);
  broken.observations[0].check_id = 'SYN-UNKNOWN';
  const result = validateRegistryDoc(broken, schema);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.message.includes('unknown check_id')));
});

test('synthetic project validates against the project schema', () => {
  assert.equal(validateSchema(projectSchema, project).ok, true);
});

test('missing registry is an explicit state, not an empty document', async () => {
  const result = await loadRegistry('/tmp/nonexistent-dsh-video-registry.json', join(FIXTURES, 'schemas', 'registry.v2.schema.json'));
  assert.equal(result.exists, false);
  assert.equal(result.doc, null);
  assert.equal(result.ok, false);
  assert.match(result.errors[0].message, /реестр не найден/);
});

test('summarizeChecks and nextObservationId', () => {
  const checks = summarizeChecks(example);
  assert.equal(checks.length, example.checks.length);
  const withOpen = checks.find((c) => c.open > 0);
  assert.ok(withOpen, 'the synthetic sample has an open observation');
  const next = nextObservationId(example, withOpen.id);
  assert.match(next, new RegExp('^OBS-' + withOpen.id + '-[0-9]{2}$'));
  assert.ok(!example.observations.some((o) => o.id === next));
});
