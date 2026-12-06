import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rm, stat, writeFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { runAllowFail, sha256File } from './util.js';

export const DEFAULT_CACHE_ROOT = join(homedir(), '.dsh', 'cache', 'video');

export function cacheRoot(config = {}) {
  return config.cacheRoot ?? process.env.DSH_VIDEO_CACHE ?? DEFAULT_CACHE_ROOT;
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function inputsKey(inputs) {
  return createHash('sha256').update(canonicalJson(inputs)).digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Serialize work per lock path inside this process; the file lock covers other processes. */
const inProcess = new Map();
function localQueue(path) {
  const previous = inProcess.get(path) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  inProcess.set(path, previous.then(() => current));
  return previous.then(() => () => release());
}

/**
 * Cross-process file lock. Stale locks older than staleMs are removed; waiters poll.
 * @returns the callback result.
 */
export async function withFileLock(lockPath, fn, { timeoutMs = 300000, staleMs = 600000 } = {}) {
  const releaseLocal = await localQueue(lockPath);
  await mkdir(dirname(lockPath), { recursive: true });
  const started = Date.now();
  let handle = null;
  try {
    while (handle === null) {
      try {
        handle = await open(lockPath, 'wx');
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const info = await stat(lockPath).catch(() => null);
        if (info && Date.now() - info.mtimeMs > staleMs) {
          await rm(lockPath, { force: true });
          continue;
        }
        if (Date.now() - started > timeoutMs) throw new Error(`lock timeout: ${lockPath}`);
        await sleep(100);
      }
    }
    await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + '\n');
    return await fn();
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
      await rm(lockPath, { force: true }).catch(() => {});
    }
    releaseLocal();
  }
}

export const gpuLockPath = (config = {}) => join(cacheRoot(config), 'gpu.lock');

/** Run one command with a timeout; resolves instead of throwing on a non-zero exit. */
function spawnWithTimeout(command, args, { cwd, env, timeoutMs, onLine, signal, onAbort }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(command, args, { cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const killTree = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
    };
    const abortHandler = () => {
      if (settled) return;
      try { onAbort?.(); } catch {}
      killTree();
    };
    if (signal) {
      if (signal.aborted) abortHandler();
      else signal.addEventListener('abort', abortHandler, { once: true });
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      reject(new Error(`${command} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const consume = (chunk, isErr) => {
      const text = String(chunk);
      if (isErr) stderr += text; else stdout += text;
      if (onLine) for (const line of text.split('\n')) if (line.trim()) onLine(line.trim(), isErr);
    };
    child.stdout.on('data', (c) => consume(c, false));
    child.stderr.on('data', (c) => consume(c, true));
    child.on('error', (error) => { if (!settled) { settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abortHandler); reject(error); } });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortHandler);
      resolve({ code: code ?? 1, stdout, stderr, ms: Date.now() - started });
    });
  });
}

/** True when systemd user scopes are usable from this process. */
export function systemdAvailable(env = process.env) {
  return Boolean(env.XDG_RUNTIME_DIR) && existsSync('/usr/bin/systemd-run');
}

/**
 * Run a command inside a transient systemd user scope with resource limits.
 * Falls back to a plain spawn with a timeout when systemd-run is unavailable.
 */
export async function runScoped({ command, args, cwd, env, limits = {}, timeoutMs = 600000, onLine, signal }) {
  const memoryMax = limits.memoryMax ?? '2G';
  const cpuQuota = limits.cpuQuota ?? '200%';
  const runtimeMaxSec = limits.runtimeMaxSec ?? Math.ceil(timeoutMs / 1000);
  if (systemdAvailable(env)) {
    const unit = `dsh-video-${process.pid}-${Date.now()}`;
    const stopScope = () => {
      try {
        const killer = spawn('/usr/bin/systemctl', ['--user', 'kill', '--signal=SIGKILL', unit], { stdio: 'ignore', detached: true });
        killer.unref();
      } catch {}
    };
    const wrapped = [
      '--user', '--scope', '--quiet', '--collect',
      `--unit=${unit}`,
      `-p`, `MemoryMax=${memoryMax}`,
      `-p`, `CPUQuota=${cpuQuota}`,
      `-p`, `RuntimeMaxSec=${runtimeMaxSec}`,
      '--', command, ...args,
    ];
    const result = await spawnWithTimeout('/usr/bin/systemd-run', wrapped, { cwd, env, timeoutMs, onLine, signal, onAbort: stopScope });
    return { ...result, mode: 'systemd-run', unit, limits: { memoryMax, cpuQuota, runtimeMaxSec } };
  }
  const result = await spawnWithTimeout(command, args, { cwd, env, timeoutMs, onLine, signal });
  return { ...result, mode: 'spawn', unit: null, limits: { memoryMax, cpuQuota, runtimeMaxSec } };
}

/** Build an artifact descriptor for one file; duration comes from ffprobe when asked. */
export async function artifact(path, { duration = null } = {}) {
  const info = await stat(path);
  return { path, sha256: await sha256File(path), bytes: info.size, duration };
}

export async function readManifest(key, config = {}) {
  const file = join(cacheRoot(config), key, 'manifest.json');
  if (!existsSync(file)) return null;
  try {
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    for (const item of manifest.artifacts ?? []) {
      if (!existsSync(item.path)) return null;
      if (await sha256File(item.path) !== item.sha256) return null;
    }
    return manifest;
  } catch {
    return null;
  }
}

export async function writeManifest(key, manifest, config = {}) {
  const dir = join(cacheRoot(config), key);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return join(dir, 'manifest.json');
}

/**
 * Cached, optionally GPU-serialized render job.
 * @returns {cached, key, mode, code, stdout, stderr, ms, artifacts, manifestPath, limits}
 */
export async function runJob({
  keyInputs = null,
  gpu = false,
  command,
  args,
  cwd,
  env = process.env,
  limits = {},
  timeoutMs = 600000,
  artifacts = [],
  onProgress = null,
  config = {},
  signal,
}) {
  const key = keyInputs ? inputsKey(keyInputs) : null;
  if (key) {
    const cached = await readManifest(key, config);
    if (cached) {
      const age = Date.now() - Date.parse(cached.createdAt ?? 0);
      if (Number.isFinite(age) && age >= 0) {
        return { cached: true, key, mode: cached.mode ?? 'cache', code: 0, stdout: '', stderr: '', ms: 0, artifacts: cached.artifacts, manifestPath: join(cacheRoot(config), key, 'manifest.json'), limits: cached.limits ?? null };
      }
    }
  }

  const execute = async () => {
    const result = await runScoped({ command, args, cwd, env, limits, timeoutMs, onLine: onProgress ?? undefined, signal });
    if (result.code !== 0) {
      const detail = result.stderr.trim().split('\n').slice(-4).join(' | ') || result.stdout.trim().slice(-400);
      throw new Error(`${command} exited ${result.code}: ${detail}`);
    }
    const files = [];
    for (const item of artifacts) files.push(await artifact(item.path ?? item, { duration: item.duration ?? null }));
    return { ...result, artifacts: files };
  };

  const result = gpu ? await withFileLock(gpuLockPath(config), execute) : await execute();
  const manifest = {
    schema: 1,
    key,
    createdAt: new Date().toISOString(),
    command,
    args,
    cwd,
    limits: result.limits,
    mode: result.mode,
    unit: result.unit,
    ms: result.ms,
    inputs: keyInputs,
    artifacts: result.artifacts,
  };
  let manifestPath = null;
  if (key) manifestPath = await writeManifest(key, manifest, config);
  return { cached: false, key, ...result, manifestPath };
}

/** List cached entries with their manifests (for diagnostics). */
export async function listCache(config = {}) {
  const root = cacheRoot(config);
  let entries = [];
  try { entries = await readdir(root); } catch { return []; }
  const out = [];
  for (const entry of entries) {
    const manifest = await readManifest(entry, config);
    if (manifest) out.push({ key: entry, createdAt: manifest.createdAt, artifacts: manifest.artifacts });
  }
  return out;
}

export { runAllowFail };
