import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { exists, run } from './util.js';
import { loadRegistry, summarizeChecks, countByStatus } from './registry.js';

const PROJECT_SCHEMA = 'project.v1.schema.json';

/** Find project.json for a directory or an explicit file. */
export async function resolveProjectFile(input) {
  const abs = resolve(input);
  const info = await stat(abs).catch(() => null);
  if (info?.isDirectory()) return join(abs, 'project.json');
  return abs;
}

/** Walk up from the project directory to the course `Курс.md`. */
export async function findCourseFile(startDir, brainRoot) {
  let dir = resolve(startDir);
  const stop = brainRoot ? resolve(brainRoot) : dirname(dir);
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = join(dir, 'Курс.md');
    if (await exists(candidate)) return candidate;
    if (dir === stop || dir === dirname(dir)) break;
    dir = dirname(dir);
  }
  return null;
}

const PATHISH = /`([^`\n]+)`|\[[^\]]*\]\(([^)\n]+)\)/g;

/** Extract path-like references from course markdown; external and code tokens are ignored. */
export function extractCourseRefs(markdown) {
  const refs = new Set();
  for (const match of markdown.matchAll(PATHISH)) {
    const raw = (match[1] ?? match[2] ?? '').trim();
    if (!raw || ['http://', 'https://', '#', 'mailto:', 'montage:', 'archive:'].some((p) => raw.startsWith(p))) continue;
    if (/^[0-9a-f]{6}$/i.test(raw)) continue;
    if (!(raw.includes('/') || /\.(md|json|html|jpg|png|mp4|txt)$/i.test(raw))) continue;
    if (raw.includes(' ')) continue;
    refs.add(raw);
  }
  return [...refs];
}

/** Check course references against the course directory and the brain root. */
export async function checkCourseRefs(courseFile, brainRoot) {
  if (!courseFile) return { file: null, checked: 0, missing: [] };
  const markdown = await readFile(courseFile, 'utf8');
  const courseDir = dirname(courseFile);
  const refs = extractCourseRefs(markdown);
  const missing = [];
  for (const ref of refs) {
    const candidates = [join(courseDir, ref), join(brainRoot ?? courseDir, ref)];
    let found = false;
    for (const candidate of candidates) if (await exists(candidate)) { found = true; break; }
    if (!found) missing.push(ref);
  }
  return { file: courseFile, checked: refs.length, missing };
}

/** Read git HEAD/date/dirty for the brain without writing anything. */
export async function brainStatus(brainRoot) {
  const out = { root: brainRoot, exists: await exists(brainRoot), head: null, date: null, dirty: 0, error: null };
  if (!out.exists) {
    out.error = 'каталог мозга не найден';
    return out;
  }
  try {
    const head = await run('git', ['-C', brainRoot, 'rev-parse', 'HEAD']);
    out.head = head.stdout.trim();
    const date = await run('git', ['-C', brainRoot, 'log', '-1', '--format=%cI']);
    out.date = date.stdout.trim();
    const status = await run('git', ['-C', brainRoot, 'status', '--porcelain=v1']);
    out.dirty = status.stdout.split('\n').filter((l) => l.trim()).length;
  } catch (error) {
    out.error = error.message;
  }
  return out;
}

/** First headings of Состояние.md, bounded. */
export async function readState(projectDir) {
  const candidates = [join(projectDir, 'Состояние.md'), join(projectDir, 'qa', 'Состояние.md')];
  for (const path of candidates) {
    if (!(await exists(path))) continue;
    const text = await readFile(path, 'utf8');
    const lines = text.split('\n').filter((l) => l.trim()).slice(0, 12);
    return { path, exists: true, excerpt: lines.join('\n').slice(0, 1200) };
  }
  return { path: candidates[0], exists: false, excerpt: '' };
}

/** Read and validate project.json; returns a plain object with resolved absolute paths. */
export async function loadProject(input, { brainRoot, schemasRoot }) {
  const projectPath = await resolveProjectFile(input);
  const projectDir = dirname(projectPath);
  const schema = JSON.parse(await readFile(join(schemasRoot, PROJECT_SCHEMA), 'utf8'));
  const { validateSchema } = await import('./jsonschema.js');
  if (!(await exists(projectPath))) {
    return { projectPath, projectDir, exists: false, project: null, errors: [{ path: '/', message: `project.json не найден: ${projectPath}` }] };
  }
  const project = JSON.parse(await readFile(projectPath, 'utf8'));
  const validation = validateSchema(schema, project);
  const errors = [...validation.errors];
  const fields = ['lecture', 'graphics', 'registry', 'history'];
  const resolved = {};
  const missing = [];
  for (const field of fields) {
    if (typeof project[field] !== 'string') continue;
    const path = isAbsolute(project[field]) ? project[field] : join(projectDir, project[field]);
    resolved[field] = path;
    if (!(await exists(path))) missing.push({ field, path, value: project[field] });
  }
  if (missing.length) {
    for (const m of missing) errors.push({ path: `/${m.field}`, message: `путь не существует: ${m.path}` });
  }
  return { projectPath, projectDir, exists: true, project, resolved, missing, errors };
}

/** Assemble the video_context summary. */
export async function buildVideoContext(input, config) {
  const loaded = await loadProject(input, config);
  const warnings = [];
  if (!loaded.exists) return { ok: false, errors: loaded.errors, warnings };
  const { project, projectDir, resolved } = loaded;
  const errors = [...loaded.errors];

  const registry = resolved.registry
    ? await loadRegistry(resolved.registry, join(config.schemasRoot, 'registry.v2.schema.json'))
    : { path: null, exists: false, doc: null, ok: false, errors: [{ path: '/', message: 'реестр не задан в project.json' }] };
  const legacyRegistry = registry.doc?.schema === 1;
  if (!registry.exists) warnings.push(`реестр не найден: ${resolved.registry ?? 'не задан в project.json'}`);
  else if (legacyRegistry) warnings.push('реестр v1: миграция на v2 не выполнена; проверки прочитаны read-only');
  else if (!registry.ok) warnings.push(`реестр не прошёл валидацию: ${registry.errors.length} ошибок`);

  const state = await readState(projectDir);
  const brain = await brainStatus(config.brainRoot);
  if (!brain.exists) warnings.push(`мозг не найден: ${config.brainRoot}`);
  if (brain.dirty > 0) warnings.push(`мозг грязен: ${brain.dirty} изменённых записей`);

  const courseFile = await findCourseFile(projectDir, config.brainRoot);
  const courseRefs = await checkCourseRefs(courseFile, config.brainRoot);
  if (courseRefs.missing.length) {
    warnings.push(`в Курс.md отсутствуют ${courseRefs.missing.length} путей (см. missingAssets)`);
  }

  const checks = registry.doc ? summarizeChecks(registry.doc) : [];
  const counts = registry.doc ? countByStatus(registry.doc.observations ?? []) : null;
  const missingAssets = [
    ...loaded.missing.map((m) => ({ source: 'project.json', field: m.field, path: m.path })),
    ...courseRefs.missing.map((ref) => ({ source: 'Курс.md', path: ref })),
  ];

  return {
    ok: true,
    project: {
      id: project.id,
      format: project.format,
      current: project.current,
      dir: projectDir,
      paths: { server: project.paths?.server, mac: project.paths?.mac },
      files: {
        lecture: resolved.lecture,
        graphics: resolved.graphics,
        registry: resolved.registry,
        history: resolved.history,
      },
    },
    registry: registry.doc ? {
      path: resolved.registry,
      status: counts,
      checks: checks.length,
      validation: { ok: legacyRegistry ? true : registry.ok, legacy: legacyRegistry, errors: legacyRegistry ? [] : registry.errors.slice(0, 20) },
    } : {
      path: resolved.registry,
      status: null,
      checks: 0,
      validation: { ok: false, errors: registry.errors.slice(0, 5) },
    },
    checks,
    state,
    brain,
    course: { file: courseFile, checked: courseRefs.checked, missing: courseRefs.missing },
    missingAssets,
    errors,
    warnings,
  };
}
