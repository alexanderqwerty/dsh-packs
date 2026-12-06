import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REMOTION_BIN, chromeVersion, assertNoSystemChrome, renderStill, renderVideo, probeArtifact, isoScan, frameDiff, OUT_ROOT } from '../lib/core/render.js';

const ready = existsSync(REMOTION_BIN) && existsSync(join(OUT_ROOT));

test('системный Chrome отклоняется', () => {
  assert.throws(() => assertNoSystemChrome(['render', '--browser-executable=/usr/bin/google-chrome']), /запрещён/);
  assert.doesNotThrow(() => assertNoSystemChrome(['render', 'src/index.ts']));
});

test('Chrome Headless Shell зафиксирован', { skip: !ready && 'fixture не установлена' }, () => {
  assert.equal(chromeVersion(), '149.0.7790.0');
});

test('still кадров 0 и 1 + diff + iso', { skip: !ready && 'fixture не установлена' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'still-'));
  const a = await renderStill({ frame: 0, out: join(dir, 'f0.png') });
  const b = await renderStill({ frame: 1, out: join(dir, 'f1.png') });
  assert.equal(a.artifacts.length, 1);
  assert.equal(a.artifacts[0].sha256.length, 64);
  assert.ok(a.artifacts[0].bytes > 1000);
  assert.notEqual(a.artifacts[0].sha256, b.artifacts[0].sha256);

  const diff = await frameDiff('ffmpeg', join(dir, 'f0.png'), join(dir, 'f1.png'));
  assert.equal(diff.identical, false);

  const scan = await isoScan('ffmpeg', { input: join(dir, 'f0.png') });
  assert.equal(scan.clusters, 0);
});

test('2s видео: кодек, fps, длительность, кэш', { skip: !ready && 'fixture не установлена' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'video-'));
  const out = join(dir, 'fixture.mp4');
  const first = await renderVideo({ out, config: { cacheRoot: join(dir, 'cache') } });
  assert.equal(first.cached, false);
  const probed = await probeArtifact('ffprobe', out);
  assert.equal(probed.probe.codec, 'h264');
  assert.ok(Math.abs(probed.probe.fps - 30) < 0.01, `fps=${probed.probe.fps}`);
  assert.ok(Math.abs(probed.duration - 2) < 0.1, `duration=${probed.duration}`);
  assert.equal(probed.bytes, first.artifacts[0].bytes);
  assert.equal(probed.sha256, first.artifacts[0].sha256);

  const second = await renderVideo({ out, config: { cacheRoot: join(dir, 'cache') } });
  assert.equal(second.cached, true);
  assert.equal(second.artifacts[0].sha256, first.artifacts[0].sha256);
});
