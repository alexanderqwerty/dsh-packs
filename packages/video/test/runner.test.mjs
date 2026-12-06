import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runScoped, runJob, withFileLock, inputsKey } from '../lib/core/runner.js';
import { exists } from '../lib/core/util.js';

test('systemd-run применяет MemoryMax/CPUQuota/RuntimeMaxSec (видно изнутри cgroup)', { skip: !process.env.XDG_RUNTIME_DIR && 'нет XDG_RUNTIME_DIR' }, async () => {
  const script = 'p=$(cut -d: -f3 /proc/self/cgroup); echo "CGROUP=$p"; cat /sys/fs/cgroup$p/memory.max; cat /sys/fs/cgroup$p/cpu.max; cat /sys/fs/cgroup$p/memory.peak';
  const result = await runScoped({ command: '/bin/sh', args: ['-c', script], limits: { memoryMax: '128M', cpuQuota: '25%', runtimeMaxSec: 10 }, timeoutMs: 20000 });
  assert.equal(result.mode, 'systemd-run');
  assert.equal(result.code, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines[1], '134217728', `memory.max: ${lines[1]}`);
  assert.equal(lines[2], '25000 100000', `cpu.max: ${lines[2]}`);
  assert.ok(lines[0].startsWith('CGROUP=/user.slice/'), lines[0]);
});

test('fallback spawn без XDG', async () => {
  const env = { ...process.env };
  delete env.XDG_RUNTIME_DIR;
  const result = await runScoped({ command: '/bin/sh', args: ['-c', 'echo fallback-ok'], env, timeoutMs: 10000 });
  assert.equal(result.mode, 'spawn');
  assert.equal(result.stdout.trim(), 'fallback-ok');
});

test('GPU-задания сериализуются файловым локом', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lock-'));
  const log = join(dir, 'order.log');
  const script = `echo start-$(date +%s%N) >> ${log}; sleep 0.6; echo end-$(date +%s%N) >> ${log}`;
  const opts = { gpu: true, command: '/bin/sh', args: ['-c', script], config: { cacheRoot: dir }, env: process.env, timeoutMs: 20000 };
  await Promise.all([runJob({ ...opts }), runJob({ ...opts })]);
  const lines = (await readFile(log, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 4, lines.join(','));
  assert.match(lines[0], /^start-/);
  assert.match(lines[1], /^end-/);
  assert.match(lines[2], /^start-/);
  assert.match(lines[3], /^end-/);
  const end1 = Number(lines[1].split('-')[1]);
  const start2 = Number(lines[2].split('-')[1]);
  assert.ok(start2 >= end1, `второе задание началось до конца первого: ${start2} < ${end1}`);
});

test('кэш по SHA-256 входов: второй запуск из manifest.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cache-'));
  const out = join(dir, 'out.txt');
  await mkdir(dir, { recursive: true });
  const args = { keyInputs: { task: 'cache-test', version: 1 }, gpu: false, command: '/bin/sh', args: ['-c', `date +%s%N > ${out}`], config: { cacheRoot: dir }, artifacts: [out], timeoutMs: 10000 };
  const first = await runJob(args);
  assert.equal(first.cached, false);
  assert.ok(first.key);
  assert.ok(await exists(join(dir, first.key, 'manifest.json')));
  const hash1 = first.artifacts[0].sha256;
  const content1 = await readFile(out, 'utf8');

  const second = await runJob(args);
  assert.equal(second.cached, true);
  assert.equal(second.artifacts[0].sha256, hash1);
  assert.equal(await readFile(out, 'utf8'), content1);

  const manifest = JSON.parse(await readFile(join(dir, first.key, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.artifacts[0].sha256, hash1);
});

test('inputsKey стабилен и учитывает порядок', () => {
  assert.equal(inputsKey({ a: 1, b: [2, 3] }), inputsKey({ b: [2, 3], a: 1 }));
  assert.notEqual(inputsKey({ a: 1 }), inputsKey({ a: 2 }));
});

test('withFileLock освобождает лок после ошибки', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'flock-'));
  const lock = join(dir, 'x.lock');
  await assert.rejects(withFileLock(lock, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await exists(lock), false);
  const value = await withFileLock(lock, async () => 42);
  assert.equal(value, 42);
});
