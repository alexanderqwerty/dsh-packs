import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runJob, artifact } from './runner.js';
import { probeMedia, compareImages } from './frames.js';
import { runAllowFail, sha256File } from './util.js';

export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FIXTURE_DIR = join(PACKAGE_ROOT, 'fixtures', 'remotion');
export const REMOTION_BIN = join(FIXTURE_DIR, 'node_modules', '.bin', 'remotion');
export const CHROME_VERSION_FILE = join(FIXTURE_DIR, 'node_modules', '.remotion', 'chrome-headless-shell', 'VERSION');
export const OUT_ROOT = join(PACKAGE_ROOT, 'out');

export const RENDER_LIMITS = { memoryMax: '2G', cpuQuota: '200%', runtimeMaxSec: 600 };

/** Reject any attempt to run Remotion with a system Chrome executable. */
export function assertNoSystemChrome(args) {
  for (const arg of args) {
    if (/--browser-executable/i.test(String(arg))) {
      throw new Error('системный Chrome запрещён: используйте встроенный Chrome Headless Shell Remotion (без --browser-executable)');
    }
  }
}

/** Fingerprint of the fixture sources so cache invalidates on any change. */
export async function fixtureFingerprint() {
  const hash = createHash('sha256');
  const files = ['package.json', 'package-lock.json', 'tsconfig.json'];
  for (const file of files) {
    const path = join(FIXTURE_DIR, file);
    if (existsSync(path)) hash.update(file).update(await readFile(path));
  }
  for (const name of (await readdir(join(FIXTURE_DIR, 'src'))).sort()) {
    hash.update(name).update(await readFile(join(FIXTURE_DIR, 'src', name)));
  }
  return hash.digest('hex');
}

export function chromeVersion() {
  try {
    return readFileSync(CHROME_VERSION_FILE, 'utf8').trim();
  } catch {
    return null;
  }
}

function remotionEnv(env = process.env) {
  return { ...env, HOME: env.HOME ?? process.env.HOME };
}

/** Render one still of the Fixture composition with cache. */
export async function renderStill({ frame = 0, out, limits = RENDER_LIMITS, config = {}, env = process.env, onProgress } = {}) {
  assertNoSystemChrome(['still', frame]);
  if (!existsSync(REMOTION_BIN)) throw new Error(`remotion CLI не найден: ${REMOTION_BIN}; выполните npm install в fixtures/remotion`);
  const target = out ?? join(OUT_ROOT, 'render', `frame-${frame}.png`);
  await mkdir(dirname(target), { recursive: true });
  const result = await runJob({
    keyInputs: { kind: 'still', frame, out: target, fixture: await fixtureFingerprint(), limits },
    gpu: true,
    command: REMOTION_BIN,
    args: ['still', 'src/index.ts', 'Fixture', target, '--frame', String(frame), '--log', 'error'],
    cwd: FIXTURE_DIR,
    env: remotionEnv(env),
    limits,
    timeoutMs: (limits.runtimeMaxSec ?? 600) * 1000,
    artifacts: [target],
    onProgress,
    config,
  });
  return { ...result, target };
}

/** Render the 2s fixture video with cache. */
export async function renderVideo({ out, limits = RENDER_LIMITS, config = {}, env = process.env, onProgress } = {}) {
  assertNoSystemChrome(['render']);
  if (!existsSync(REMOTION_BIN)) throw new Error(`remotion CLI не найден: ${REMOTION_BIN}; выполните npm install в fixtures/remotion`);
  const target = out ?? join(OUT_ROOT, 'render', 'fixture.mp4');
  await mkdir(dirname(target), { recursive: true });
  const result = await runJob({
    keyInputs: { kind: 'video', out: target, fixture: await fixtureFingerprint(), limits, codec: 'h264' },
    gpu: true,
    command: REMOTION_BIN,
    args: ['render', 'src/index.ts', 'Fixture', target, '--codec=h264', '--log=error', '--concurrency=1'],
    cwd: FIXTURE_DIR,
    env: remotionEnv(env),
    limits,
    timeoutMs: (limits.runtimeMaxSec ?? 600) * 1000,
    artifacts: [target],
    onProgress,
    config,
  });
  return { ...result, target };
}

/** Render a pool of stills (contact-sheet inputs). */
export async function renderPool({ frames = [0, 15, 30, 45, 59], outDir = join(OUT_ROOT, 'render', 'pool'), limits = RENDER_LIMITS, config = {}, env = process.env } = {}) {
  await mkdir(outDir, { recursive: true });
  const files = [];
  let cached = true;
  for (const frame of frames) {
    const result = await renderStill({ frame, out: join(outDir, `frame-${String(frame).padStart(3, '0')}.png`), limits, config, env });
    cached = cached && result.cached;
    files.push(...result.artifacts);
  }
  return { cached, frames, files, outDir };
}

/** ffprobe summary for one rendered artifact, with duration filled in. */
export async function probeArtifact(ffprobe, path) {
  const info = await probeMedia(ffprobe, path);
  const base = await artifact(path, { duration: info.duration ?? null });
  return { ...base, probe: info };
}

/** Count scene changes above a threshold; the fixture has no cuts, so 0 is expected. */
export async function isoScan(ffmpeg, { input, threshold = 0.35 } = {}) {
  const { stderr } = await runAllowFail(ffmpeg, ['-hide_banner', '-i', input, '-vf', `select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-']);
  const times = [...stderr.matchAll(/pts_time:([0-9.]+)/g)].map((m) => Number(m[1]));
  return { threshold, clusters: times.length, times };
}

/** Compare two stills (PSNR/SSIM) — proves the motion actually changes pixels. */
export function frameDiff(ffmpeg, a, b) {
  return compareImages(ffmpeg, { a, b });
}

/** ffmpeg overlay of an image/video over a base video. */
export async function overlayVideo({ ffmpeg = 'ffmpeg', base, overlay, out, x = 0, y = 0, config = {} } = {}) {
  assertNoSystemChrome([ffmpeg]);
  if (!base || !overlay) throw new Error('overlay требует base и overlay');
  const target = out ?? join(OUT_ROOT, 'render', 'overlay.mp4');
  await mkdir(dirname(target), { recursive: true });
  const result = await runJob({
    keyInputs: { kind: 'overlay', base: await sha256File(base), overlay: await sha256File(overlay), x, y },
    gpu: true,
    command: ffmpeg,
    args: ['-hide_banner', '-loglevel', 'error', '-i', base, '-i', overlay, '-filter_complex', `overlay=${x}:${y}`, '-y', target],
    limits: RENDER_LIMITS,
    timeoutMs: 600000,
    artifacts: [target],
    config,
  });
  return { ...result, target };
}

export function chromeExecutable() {
  return join(FIXTURE_DIR, 'node_modules', '.remotion', 'chrome-headless-shell', 'linux64', 'chrome-headless-shell-linux64', 'chrome-headless-shell');
}
