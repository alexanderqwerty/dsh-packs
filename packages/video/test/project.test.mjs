import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, mkdir, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractCourseRefs, loadProject, buildVideoContext } from '../lib/core/project.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'contracts');
const SCHEMAS = join(FIXTURES, 'schemas');
const SAMPLE_REGISTRY = join(FIXTURES, 'examples', 'registry.synthetic.json');
const tick = String.fromCharCode(96);

async function fixture() {
  const brain = await mkdtemp(join(tmpdir(), 'dsh-video-brain-'));
  const course = join(brain, 'sample-project');
  const video = join(course, 'lesson');
  await mkdir(join(video, 'graphics'), { recursive: true });
  await writeFile(join(video, 'lecture.json'), JSON.stringify({ title: 'Synthetic sample' }));
  await writeFile(join(course, 'history.md'), '# Synthetic history' + String.fromCharCode(10));
  await cp(SAMPLE_REGISTRY, join(course, 'quality-checks.json'));
  await writeFile(join(course, 'Курс.md'), 'See ' + tick + 'lesson/graphics' + tick + ' and ' + tick + 'missing-asset.png' + tick + '.');
  const project = {
    schema: 1, id: 'sample-project/v1', format: 'lecture',
    lecture: 'lecture.json', graphics: 'graphics',
    registry: '../quality-checks.json', current: 'v1', history: '../history.md',
    paths: { server: '/example/server/media', mac: '/example/client/media' },
  };
  await writeFile(join(video, 'project.json'), JSON.stringify(project, null, 2));
  return { brain, video };
}

test('extractCourseRefs ignores URLs, colors, and montage URIs', () => {
  const refs = extractCourseRefs([tick + 'PROJECT.md' + tick, tick + '#AABBCC' + tick, tick + 'https://example.test' + tick, tick + 'montage:a/b' + tick, '[x](docs/a.md)', tick + 'img/a.png' + tick].join(', '));
  assert.deepEqual(refs.sort(), ['PROJECT.md', 'docs/a.md', 'img/a.png'].sort());
});

test('loadProject validates synthetic files and warns about missing assets', async () => {
  const { brain, video } = await fixture();
  const loaded = await loadProject(join(video, 'project.json'), { brainRoot: brain, schemasRoot: SCHEMAS });
  assert.equal(loaded.exists, true);
  assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors));
  const context = await buildVideoContext(join(video, 'project.json'), { brainRoot: brain, schemasRoot: SCHEMAS });
  assert.equal(context.ok, true);
  assert.equal(context.registry.validation.ok, true);
  assert.ok(context.missingAssets.some((m) => m.path.includes('missing-asset.png')));
  assert.ok(context.warnings.length > 0);
  assert.ok(context.checks.length > 0);
});

test('missing project.json is an explicit error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-video-empty-'));
  const loaded = await loadProject(join(dir, 'project.json'), { brainRoot: dir, schemasRoot: SCHEMAS });
  assert.equal(loaded.exists, false);
  assert.match(loaded.errors[0].message, /project\.json не найден/);
});

test('missing lecture is reported as an error and missing asset', async () => {
  const { brain, video } = await fixture();
  const projectPath = join(video, 'project.json');
  const project = JSON.parse(await readFile(projectPath, 'utf8'));
  project.lecture = 'missing-lecture.json';
  await writeFile(projectPath, JSON.stringify(project));
  const result = await loadProject(projectPath, { brainRoot: brain, schemasRoot: SCHEMAS });
  assert.ok(result.errors.some((e) => e.path === '/lecture'));
  assert.ok(result.missing.some((m) => m.field === 'lecture'));
});
