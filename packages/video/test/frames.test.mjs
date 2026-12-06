import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTime, parseTimes, makeBoard, cropImage, compareImages, safeZone, TILE } from '../lib/core/frames.js';
import { run } from '../lib/core/util.js';

const ffmpegVersion = spawnSync('ffmpeg', ['-version']);
const hasFfmpeg = ffmpegVersion.status === 0;
const hasDrawtext = hasFfmpeg && spawnSync('ffmpeg', ['-filters']).stdout?.toString().includes('drawtext');

test('parseTime понимает секунды и mm:ss', () => {
  assert.equal(parseTime(12.5), 12.5);
  assert.equal(parseTime('12.5'), 12.5);
  assert.equal(parseTime('00:12.500'), 12.5);
  assert.equal(parseTime('01:00:01.5'), 3601.5);
  assert.throws(() => parseTime('не время'), /не разобрано/);
  assert.deepEqual(parseTimes(['1', '00:02']), [1, 2]);
});

test('борд, кроп, дифф и safe-zone на ffmpeg', { skip: !hasDrawtext && 'ffmpeg без drawtext' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'frames-'));
  const a = join(dir, 'a.png');
  const b = join(dir, 'b.png');
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=1920x1080', '-frames:v', '1', '-y', a]);
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=1920x1080', '-frames:v', '1', '-y', b]);

  const board = await makeBoard('ffmpeg', {
    entries: [{ path: a, timecode: '00:00.000', scene: 'Сцена 1' }, { path: b, timecode: '00:01.000', scene: 'Сцена 2' }],
    out: join(dir, 'board.png'), cols: 2,
  });
  assert.equal(board.frames, 2);
  assert.ok(board.width > 0 && board.height > 0);

  const crop = await cropImage('ffmpeg', { input: a, out: join(dir, 'crop.png'), region: { x: 100, y: 100, w: 200, h: 200 } });
  assert.ok(crop.sha256.length === 64);

  const diff = await compareImages('ffmpeg', { a, b });
  assert.ok(diff.psnr !== null || diff.identical === false);

  const same = await compareImages('ffmpeg', { a, b: a });
  assert.equal(same.identical, true);

  const zone = await safeZone('ffmpeg', { input: a, out: join(dir, 'safe.png'), width: 1920, height: 1080 });
  assert.equal(zone.safe.w, 1920 - 2 * Math.round(1920 * 0.0583));
});

/**
 * Crop raw RGB pixels. A pixel-level check is needed here: the board label
 * regression is invisible to width/height assertions (ffmpeg clamps the
 * out-of-canvas pad instead of failing).
 */
async function rawPixels(input, { x, y, w, h }, out) {
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', input,
    '-vf', `crop=${w}:${h}:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-y', out]);
  return readFile(out);
}

test('борд кладёт кадр сверху холста и не режет подпись', { skip: !hasDrawtext && 'ffmpeg без drawtext' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-label-'));
  const red = join(dir, 'red.png');
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=640x360', '-frames:v', '1', '-y', red]);

  const board = await makeBoard('ffmpeg', {
    entries: [{ path: red, timecode: '00:00.000' }, { path: red, timecode: '00:01.000' }],
    out: join(dir, 'board.png'), cols: 2,
  });
  assert.equal(board.width, 2 * TILE.width);
  assert.equal(board.height, TILE.height + TILE.labelHeight);

  // 1. Верхняя строка кадра не обрезана и не сдвинута вниз.
  const top = await rawPixels(board.path, { x: 10, y: 10, w: 1, h: 1 }, join(dir, 'top.rgb'));
  assert.ok(top[0] > 180 && top[1] < 80 && top[2] < 80, `верх борда не красный: ${[...top]}`);

  // 2. Под кадром начинается чёрная полоса подписи, а не продолжение кадра.
  const bandTop = await rawPixels(board.path, { x: 10, y: TILE.height + 4, w: 1, h: 1 }, join(dir, 'band.rgb'));
  assert.ok(bandTop[0] < 40 && bandTop[1] < 40 && bandTop[2] < 40, `полоса подписи не чёрная: ${[...bandTop]}`);

  // 3. В полосе подписи есть светлые пиксели текста.
  const band = await rawPixels(board.path, { x: 0, y: TILE.height, w: board.width, h: TILE.labelHeight }, join(dir, 'label.rgb'));
  let bright = 0;
  for (let i = 0; i < band.length; i += 3) {
    if (band[i] > 200 && band[i + 1] > 200 && band[i + 2] > 200) bright += 1;
  }
  assert.ok(bright > 30, `в полосе подписи нет текста: ${bright} светлых пикселей`);
});
