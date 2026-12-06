import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exists, runAllowFail, sha256File, writeJsonAtomic } from './util.js';
import { cacheRoot, gpuLockPath, inputsKey, readManifest, runJob, withFileLock } from './runner.js';
import { loadProject } from './project.js';
import { probeMedia } from './frames.js';

export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const RVM_WORKER = join(PACKAGE_ROOT, 'lib', 'python', 'rvm_matte.py');
export const DEFAULT_RVM_PYTHON = join(PACKAGE_ROOT, 'venv-rvm', 'bin', 'python');
export const DEFAULT_OUT_ROOT = join(PACKAGE_ROOT, 'out');
export const DEFAULT_MEDIA_ROOT = process.env.DSH_VIDEO_MEDIA_ROOT ?? null;
export const MATTE_LIMITS = { memoryMax: '2G', cpuQuota: '200%' };
export const DEFAULT_MAX_FRAMES = 2000;

/** Typed refusal for media.matte; `code` is stable for tests and callers. */
export class MatteError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'MatteError';
    this.code = code;
    this.details = details;
  }
}

function isInside(child, parent) {
  const rel = relative(resolve(parent), resolve(child));
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel) && !rel.startsWith(`..${sep}`);
}

function isAtOrInside(child, parent) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

function parseJsonLine(line) {
  try {
    return JSON.parse(String(line).trim());
  } catch {
    return null;
  }
}

function lastJsonLine(text) {
  for (const line of String(text ?? '').trim().split('\n').reverse()) {
    const value = parseJsonLine(line);
    if (value) return value;
  }
  return null;
}

/** Streaming SHA-256; safe for multi-GB sources (sha256File reads the whole file). */
export function sha256FileStream(path, { onChunk } = {}) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    let read = 0;
    const stream = createReadStream(path, { highWaterMark: 8 * 1024 * 1024 });
    stream.on('data', (chunk) => {
      hash.update(chunk);
      read += chunk.length;
      onChunk?.(read);
    });
    stream.on('error', reject);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

/**
 * SHA-256 of a source file with a sidecar cache keyed by path+size+mtime.
 * The cache avoids re-reading large source files on every matte call while the
 * provenance still records the real content hash.
 */
export async function sha256FileCached(path, { config = {}, onProgress } = {}) {
  const info = await stat(path);
  const key = inputsKey({ path: resolve(path), size: info.size, mtimeMs: Math.round(info.mtimeMs) });
  const file = join(cacheRoot(config), 'source-sha', `${key}.json`);
  if (await exists(file)) {
    try {
      const cached = JSON.parse(await readFile(file, 'utf8'));
      if (cached.path === resolve(path) && cached.size === info.size && cached.mtimeMs === Math.round(info.mtimeMs) && cached.sha256) {
        onProgress?.({ read: info.size, total: info.size, cached: true });
        return cached.sha256;
      }
    } catch {
      // fall through and recompute
    }
  }
  let last = 0;
  const sha256 = await sha256FileStream(path, {
    onChunk: (read) => {
      if (onProgress && (read - last >= 256 * 1024 * 1024 || read === info.size)) {
        last = read;
        onProgress({ read, total: info.size, cached: false });
      }
    },
  });
  await writeJsonAtomic(file, { path: resolve(path), size: info.size, mtimeMs: Math.round(info.mtimeMs), sha256, createdAt: new Date().toISOString() });
  return sha256;
}

/** CUDA must be the first active provider; anything else is a refusal. */
export function requireCudaFirst(providers = []) {
  if (!Array.isArray(providers) || providers[0] !== 'CUDAExecutionProvider') {
    throw new MatteError('CUDA_REQUIRED', `CUDAExecutionProvider должен быть первым активным провайдером, получено: ${JSON.stringify(providers)}`, { providers });
  }
  return true;
}

/** Resolve `montage:`/`archive:` media URIs against the project/server root. */
export function resolveMediaPath(value, { project = null, baseDir = process.cwd(), mediaRoot = DEFAULT_MEDIA_ROOT } = {}) {
  if (typeof value !== 'string' || !value.trim()) throw new MatteError('PATH_MISSING', 'путь не задан');
  const raw = value.trim();
  const namespaced = /^([a-zA-Z][\w-]*):(.*)$/s.exec(raw);
  if (namespaced) {
    const scheme = namespaced[1].toLowerCase();
    const rest = namespaced[2].replace(/^[/\\]+/, '');
    if (scheme === 'file') return resolve(rest);
    if (scheme === 'montage' || scheme === 'archive') {
      const root = project?.paths?.server ?? mediaRoot;
      if (!root) throw new MatteError('MEDIA_ROOT_MISSING', `не задан media root для ${scheme}:`);
      return resolve(root, scheme, rest);
    }
    throw new MatteError('URI_UNSUPPORTED', `неподдерживаемая схема пути: ${scheme}:`);
  }
  if (isAbsolute(raw)) return resolve(raw);
  return resolve(baseDir, raw);
}

/** Read project/lecture and validate the RVM block, source and weights. */
export async function loadMatteSpec({ project, lecture, source, config = {} }) {
  let loaded = null;
  if (project) {
    loaded = await loadProject(project, config);
    if (!loaded.exists) throw new MatteError('PROJECT_NOT_FOUND', `project.json не найден: ${loaded.projectPath}`);
  }
  const lecturePath = lecture ? resolve(lecture) : loaded?.resolved?.lecture;
  if (!lecturePath) throw new MatteError('LECTURE_REQUIRED', 'нужен project.json или lecture.json');
  if (!(await exists(lecturePath))) throw new MatteError('LECTURE_NOT_FOUND', `lecture.json не найден: ${lecturePath}`);
  const lectureJson = JSON.parse(await readFile(lecturePath, 'utf8'));
  const rvm = lectureJson.rvm;
  if (!rvm || typeof rvm !== 'object') {
    throw new MatteError('RVM_CONFIG_MISSING',
      `в ${lecturePath} нет блока rvm; передайте lecture.json с блоком rvm`,
      { lecture: lecturePath });
  }
  const mediaRoot = config.mediaRoot ?? DEFAULT_MEDIA_ROOT;
  const baseDir = dirname(lecturePath);
  const projectJson = loaded?.project ?? null;
  const sourceUri = source ?? lectureJson.source;
  if (!sourceUri) throw new MatteError('SOURCE_MISSING', 'в lecture.json нет source и не задан аргумент source');
  const sourcePath = resolveMediaPath(sourceUri, { project: projectJson, baseDir, mediaRoot });
  if (!(await exists(sourcePath))) throw new MatteError('SOURCE_NOT_FOUND', `исходник не найден: ${sourcePath}`);

  const weightsUri = rvm.weights;
  if (!weightsUri) throw new MatteError('RVM_CONFIG_MISSING', 'в lecture.json rvm нет weights');
  const weightsPath = resolveMediaPath(weightsUri, { project: projectJson, baseDir, mediaRoot });
  if (!(await exists(weightsPath))) throw new MatteError('WEIGHTS_NOT_FOUND', `веса не найдены: ${weightsPath}`);

  const expectedSha = rvm.weightsSha256 ?? rvm.weights_sha256;
  if (typeof expectedSha !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedSha)) {
    throw new MatteError('RVM_SHA_MISSING', 'в rvm нет корректного weightsSha256');
  }
  const weightsSha = await sha256FileStream(weightsPath);
  const weightsBytes = (await stat(weightsPath)).size;
  if (weightsSha.toLowerCase() !== expectedSha.toLowerCase()) {
    throw new MatteError('WEIGHTS_SHA_MISMATCH', `SHA-256 весов не совпал: ${weightsSha} != ${expectedSha}`, { expected: expectedSha, actual: weightsSha });
  }

  const crop720 = rvm.crop720;
  if (!Array.isArray(crop720) || crop720.length !== 4 || !crop720.every((v) => Number.isFinite(Number(v)))) {
    throw new MatteError('RVM_CONFIG_MISSING', 'rvm.crop720 должен быть [x,y,w,h]');
  }
  const inputSize = rvm.inputSize ?? rvm.input_size;
  if (!Array.isArray(inputSize) || inputSize.length !== 2 || !inputSize.every((v) => Number(v) > 0)) {
    throw new MatteError('RVM_CONFIG_MISSING', 'rvm.inputSize должен быть [w,h]');
  }
  const ratio = Number(rvm.downsampleRatio ?? rvm.downsample_ratio);
  if (!Number.isFinite(ratio) || ratio <= 0) throw new MatteError('RVM_CONFIG_MISSING', 'rvm.downsampleRatio должен быть > 0');

  const probe = await probeMedia(config.ffprobe ?? 'ffprobe', sourcePath);
  if (!probe.width || !probe.height) throw new MatteError('SOURCE_PROBE', `не удалось прочитать размер исходника: ${sourcePath}`);
  if (!probe.fps) throw new MatteError('SOURCE_PROBE', `не удалось прочитать fps исходника: ${sourcePath}`);

  const factor = probe.width / 1280;
  const crop = crop720.map((v) => Math.round(Number(v) * factor));
  const [x, y, w, h] = crop;
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > probe.width || y + h > probe.height) {
    throw new MatteError('CROP_OUTSIDE', `crop720 ${JSON.stringify(crop720)} → ${JSON.stringify(crop)} вне исходника ${probe.width}x${probe.height}`);
  }
  const cropAspect = w / h;
  const outAspect = Number(inputSize[0]) / Number(inputSize[1]);
  if (Math.abs(cropAspect - outAspect) > 0.02) {
    throw new MatteError('CROP_ASPECT', `crop ${w}x${h} (${cropAspect.toFixed(4)}) не совпадает с inputSize ${inputSize[0]}x${inputSize[1]} (${outAspect.toFixed(4)})`);
  }

  return {
    project: projectJson,
    projectPath: loaded?.projectPath ?? null,
    lecturePath,
    lecture: lectureJson,
    sourcePath,
    sourceProbe: probe,
    weightsPath,
    weightsBytes,
    expectedWeightsSha: expectedSha,
    weightsSha,
    crop720: crop720.map(Number),
    cropSource: crop,
    inputSize: [Number(inputSize[0]), Number(inputSize[1])],
    ratio,
  };
}

function startSecondsOf(item, fps) {
  if (Number.isFinite(Number(item.startSeconds))) return Number(item.startSeconds);
  if (Number.isFinite(Number(item.startFrame))) return Number(item.startFrame) / fps;
  throw new MatteError('RANGE_INVALID', 'сегмент должен содержать startSeconds или startFrame');
}

/** Normalize one range or an EDL segment list; returns frame counts and reset indices. */
export function normalizeSegments({ range, segments, fps, maxFrames = DEFAULT_MAX_FRAMES, allowFull = false } = {}) {
  if (!Number.isFinite(Number(fps)) || Number(fps) <= 0) throw new MatteError('FPS_INVALID', 'нужен положительный fps исходника');
  if (range && segments) throw new MatteError('RANGE_CONFLICT', 'передайте либо range, либо segments, не оба');
  const items = segments ?? (range ? [range] : null);
  if (!items || !Array.isArray(items) || items.length === 0) throw new MatteError('RANGE_REQUIRED', 'нужен range или segments');
  const normalized = items.map((item) => {
    if (!item || typeof item !== 'object') throw new MatteError('RANGE_INVALID', 'элемент диапазона должен быть объектом');
    const startSeconds = startSecondsOf(item, Number(fps));
    if (startSeconds < 0) throw new MatteError('RANGE_INVALID', 'startSeconds не может быть отрицательным');
    let frames = item.frames ?? item.frameCount;
    if (frames === undefined && item.endSeconds !== undefined) {
      frames = Math.round((Number(item.endSeconds) - startSeconds) * Number(fps));
    }
    frames = Number(frames);
    if (!Number.isInteger(frames) || frames <= 0) throw new MatteError('RANGE_INVALID', `frames должен быть целым > 0 (${JSON.stringify(item)})`);
    return { startSeconds: Number(startSeconds.toFixed(6)), frames };
  });
  const totalFrames = normalized.reduce((sum, item) => sum + item.frames, 0);
  if (totalFrames > maxFrames && !allowFull) {
    throw new MatteError('FRAME_LIMIT', `запрошено ${totalFrames} кадров; лимит ${maxFrames}. Для полного прогона передайте allowFull: true`, { totalFrames, maxFrames });
  }
  const stateResetFrameIndices = [];
  let done = 0;
  for (const item of normalized) {
    stateResetFrameIndices.push(done);
    done += item.frames;
  }
  return { segments: normalized, totalFrames, stateResetFrameIndices };
}

function cleanVersion(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new MatteError('VERSION_INVALID', 'version должен состоять из A-Z a-z 0-9 . _ -');
  }
  return value;
}

/** Run the Python worker with cache, GPU lock and per-frame progress. */
export async function runMatte({
  spec, range, segments, version, overwrite = false, allowFull = false,
  python = DEFAULT_RVM_PYTHON, config = {}, maxFrames = DEFAULT_MAX_FRAMES,
  onProgress = () => {}, signal,
} = {}) {
  if (!(await exists(RVM_WORKER))) throw new MatteError('WORKER_NOT_FOUND', `воркер не найден: ${RVM_WORKER}`);
  if (!(await exists(python))) throw new MatteError('PYTHON_NOT_FOUND', `Python venv не найден: ${python}`);
  version = cleanVersion(version);
  const plan = normalizeSegments({ range, segments, fps: spec.sourceProbe.fps, maxFrames, allowFull });
  const outRoot = resolve(config.outRoot ?? DEFAULT_OUT_ROOT);
  const mediaRoot = config.mediaRoot ?? DEFAULT_MEDIA_ROOT;
  const outDir = join(outRoot, 'media', version);
  const protectedRoots = [mediaRoot, ...(Array.isArray(config.protectedOutputRoots) ? config.protectedOutputRoots : [])].filter(Boolean);
  if (protectedRoots.some((root) => isAtOrInside(outDir, root))) {
    throw new MatteError('OUT_PROTECTED_ROOT', 'каталог результата попадает в защищённый корень исходных данных');
  }
  if (!isInside(outDir, outRoot) || !relative(outRoot, outDir).startsWith('media')) {
    throw new MatteError('OUT_LAYOUT', `каталог результата должен быть внутри ${join(outRoot, 'media')}`);
  }
  const masksDir = join(outDir, 'masks');
  const provenancePath = join(outDir, 'provenance.json');
  const requestPath = join(outDir, 'request.json');

  onProgress('sha256 исходника');
  const sourceSha = await sha256FileCached(spec.sourcePath, {
    config,
    onProgress: ({ read, total }) => onProgress(`sha256 ${Math.round((read / total) * 100)}%`),
  });
  const workerSha = await sha256File(RVM_WORKER);
  const keyInputs = {
    kind: 'rvm-matte', schema: 1, version,
    source: { path: spec.sourcePath, bytes: spec.sourceProbe.bytes ?? null, sha256: sourceSha },
    weights: { path: spec.weightsPath, bytes: spec.weightsBytes ?? null, sha256: spec.weightsSha },
    crop720: spec.crop720, cropSource: spec.cropSource, inputSize: spec.inputSize,
    ratio: spec.ratio, segments: plan.segments, outDir, workerSha,
  };
  const key = inputsKey(keyInputs);
  const cachedManifest = await readManifest(key, config);
  if (cachedManifest && (await exists(provenancePath))) {
    const provenance = JSON.parse(await readFile(provenancePath, 'utf8'));
    onProgress('100%');
    return {
      ok: true, cached: true, key, outDir, masksDir, masks: plan.totalFrames,
      frames: plan.totalFrames, provenance: provenancePath,
      state_reset_frame_indices: provenance.params?.state_reset_frame_indices,
      provider: provenance.provider, weights_sha256: provenance.weights?.sha256,
    };
  }
  if (await exists(masksDir)) {
    const entries = await readdir(masksDir);
    if (entries.length > 0) {
      if (!overwrite) throw new MatteError('OUT_EXISTS', `каталог уже содержит маски: ${masksDir}; передайте overwrite: true или новую version`);
      await rm(masksDir, { recursive: true, force: true });
    }
  }
  await mkdir(masksDir, { recursive: true });

  const request = {
    schema: 1,
    kind: 'rvm-matte',
    source: spec.sourcePath,
    source_sha256: sourceSha,
    source_bytes: spec.sourceProbe.bytes ?? null,
    source_width: spec.sourceProbe.width,
    source_height: spec.sourceProbe.height,
    source_probe: spec.sourceProbe,
    weights: spec.weightsPath,
    weights_sha256: spec.weightsSha,
    crop720: spec.crop720,
    crop: spec.cropSource,
    out_size: spec.inputSize,
    downsample_ratio: spec.ratio,
    segments: plan.segments.map((item) => ({ start_seconds: item.startSeconds, frames: item.frames })),
    out_dir: outDir,
    masks_dir: masksDir,
    protected_output_roots: [...new Set([mediaRoot, ...(Array.isArray(config.protectedOutputRoots) ? config.protectedOutputRoots : [])].filter(Boolean).map((root) => resolve(root)))],
    warmup: Number(config.warmupFrames ?? 5),
    device: 'cuda',
  };
  await writeJsonAtomic(requestPath, request);
  const maskPaths = Array.from({ length: plan.totalFrames }, (_, i) => join(masksDir, `${String(i).padStart(5, '0')}.png`));
  const runtimeMaxSec = Math.min(7200, Math.max(600, Math.ceil(plan.totalFrames / 10) + 300));
  const result = await runJob({
    keyInputs,
    gpu: true,
    command: python,
    args: [RVM_WORKER, 'run', '--request', requestPath],
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
    limits: { ...MATTE_LIMITS, runtimeMaxSec },
    timeoutMs: runtimeMaxSec * 1000,
    artifacts: [requestPath, provenancePath, ...maskPaths],
    onProgress: (line) => {
      const progress = parseJsonLine(line);
      if (progress?.event === 'progress' && Number.isFinite(progress.done)) {
        onProgress(`${progress.done}/${progress.total}`);
      }
    },
    config,
    signal,
  });
  if (!(await exists(provenancePath))) throw new MatteError('PROVENANCE_MISSING', `воркер не создал ${provenancePath}`);
  const provenance = JSON.parse(await readFile(provenancePath, 'utf8'));
  if (Number(provenance.frames) !== plan.totalFrames || Number(provenance.masks) !== plan.totalFrames) {
    throw new MatteError('FRAME_COUNT', `провенанс сообщает ${provenance.frames}/${provenance.masks} масок, ожидалось ${plan.totalFrames}`);
  }
  return {
    ok: true, cached: Boolean(result.cached), key, outDir, masksDir, masks: plan.totalFrames,
    frames: plan.totalFrames, provenance: provenancePath,
    state_reset_frame_indices: provenance.params?.state_reset_frame_indices,
    provider: provenance.provider, weights_sha256: provenance.weights?.sha256,
    timing: provenance.timing, vram: provenance.vram, jobMs: result.ms,
  };
}

/** Load the model once before the job: hard CUDA-first refusal, GPU lock held. */
export async function preflightRvm({ python = DEFAULT_RVM_PYTHON, weightsPath, config = {}, signal } = {}) {
  if (!(await exists(RVM_WORKER))) throw new MatteError('WORKER_NOT_FOUND', `воркер не найден: ${RVM_WORKER}`);
  if (!(await exists(python))) throw new MatteError('PYTHON_NOT_FOUND', `Python venv не найден: ${python}`);
  if (!(await exists(weightsPath))) throw new MatteError('WEIGHTS_NOT_FOUND', `веса не найдены: ${weightsPath}`);
  return withFileLock(gpuLockPath(config), async () => {
    const result = await runAllowFail(python, [RVM_WORKER, 'preflight', '--weights', weightsPath], {
      timeoutMs: 120000, signal,
    });
    const data = lastJsonLine(result.stdout);
    if (result.code !== 0 || data?.ok !== true) {
      throw new MatteError(data?.code ?? 'CUDA_REQUIRED', data?.message ?? `preflight завершился с кодом ${result.code}: ${String(result.stderr).trim().slice(-500)}`, data?.details ?? {});
    }
    requireCudaFirst(data.session_providers);
    return data;
  });
}

function refusal(code, message, details = {}) {
  return { ok: false, action: 'media.matte', allowed: false, code, reason: message, details };
}

function refusalFrom(error) {
  if (error instanceof MatteError) return refusal(error.code, error.message, error.details);
  return refusal('INTERNAL', String(error?.message ?? error));
}

function asJson(value, name) {
  if (value === undefined || value === null || typeof value === 'object') return value;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { throw new MatteError('RANGE_INVALID', `${name}: некорректный JSON`); }
  }
  throw new MatteError('RANGE_INVALID', `${name}: ожидался объект или массив`);
}
