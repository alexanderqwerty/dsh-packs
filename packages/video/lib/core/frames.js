import { mkdir, writeFile, readFile, copyFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { run, sha256File, timecode } from './util.js';

export const DEFAULT_FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
export const TILE = { width: 640, height: 360, labelHeight: 48 };

/** Parse "12", "12.5", "00:12", "00:12.500" into seconds. */
export function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const s = String(value ?? '').trim().replace(',', '.');
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$/.exec(s);
  if (!m) throw new Error(`не разобрано время: ${JSON.stringify(value)}`);
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

export function parseTimes(times) {
  const list = (Array.isArray(times) ? times : [times]).filter((t) => t !== undefined && t !== null && t !== '');
  if (list.length === 0) throw new Error('нужен хотя бы один момент времени');
  return list.map(parseTime);
}

function drawTextEscape(text) {
  return String(text ?? '').replace(/[\r\n]+/g, ' ').replace(/[%\\:']/g, ' ').slice(0, 120);
}

/** ffprobe summary of one media file. */
export async function probeMedia(ffprobe, path) {
  const { stdout } = await run(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path]);
  const data = JSON.parse(stdout);
  const video = (data.streams ?? []).find((s) => s.codec_type === 'video');
  return {
    path,
    codec: video?.codec_name ?? null,
    duration: Number(data.format?.duration ?? 0) || null,
    width: video?.width ?? null,
    height: video?.height ?? null,
    fps: video?.r_frame_rate ? Number(String(video.r_frame_rate).split('/')[0]) / Number(String(video.r_frame_rate).split('/')[1] || 1) : null,
    bytes: Number(data.format?.size ?? 0) || null,
  };
}

/** Extract a still at one timestamp. */
export async function extractFrame(ffmpeg, { input, time, out, signal }) {
  await mkdir(dirname(out), { recursive: true });
  await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', String(time), '-i', input, '-frames:v', '1', '-y', out], { signal });
  return { path: out, time, timecode: timecode(time), sha256: await sha256File(out) };
}

/** Extract several stills named by timecode. */
export async function extractFrames(ffmpeg, { input, times, outDir, prefix = 'frame', signal }) {
  await mkdir(outDir, { recursive: true });
  const files = [];
  let done = 0;
  for (const time of times) {
    const name = `${prefix}-${timecode(time).replace(/[:.]/g, '-')}.png`;
    const out = join(outDir, name);
    const file = await extractFrame(ffmpeg, { input, time, out, signal });
    files.push({ ...file, bytes: (await readFile(out)).length });
    done += 1;
    if (signal?.aborted) throw new Error('отменено');
  }
  return files;
}

async function labeledTile(ffmpeg, { input, out, label, fontFile, signal }) {
  const textPath = `${out}.txt`;
  await writeFile(textPath, drawTextEscape(label), 'utf8');
  const vf = [
    `scale=${TILE.width}:${TILE.height}:force_original_aspect_ratio=decrease`,
    `pad=${TILE.width}:${TILE.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    `pad=${TILE.width}:${TILE.height + TILE.labelHeight}:0:0:color=black`,
    `drawtext=fontfile=${fontFile}:textfile=${textPath}:fontcolor=white:fontsize=20:x=8:y=${TILE.height + 12}`,
  ].join(',');
  await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', input, '-vf', vf, '-frames:v', '1', '-y', out], { signal });
}

/** Build a labeled contact sheet from [{path, timecode, scene}] using ffmpeg only. */
export async function makeBoard(ffmpeg, { entries, out, cols = 4, fontFile = DEFAULT_FONT, signal }) {
  if (!entries.length) throw new Error('борд без кадров');
  const width = Math.max(1, Math.min(cols, entries.length));
  await mkdir(dirname(out), { recursive: true });
  const tiles = [];
  for (const [i, entry] of entries.entries()) {
    const label = [entry.timecode, entry.scene].filter(Boolean).join(' · ') || `кадр ${i + 1}`;
    const tile = join(dirname(out), `.tile-${process.pid}-${i}.png`);
    await labeledTile(ffmpeg, { input: entry.path, out: tile, label, fontFile, signal });
    tiles.push(tile);
  }
  if (tiles.length === 1) {
    await copyFile(tiles[0], out);
  } else {
    const layout = tiles.map((_, i) => `${(i % width) * TILE.width}_${Math.floor(i / width) * (TILE.height + TILE.labelHeight)}`).join('|');
    const args = ['-hide_banner', '-loglevel', 'error'];
    for (const tile of tiles) args.push('-i', tile);
    const filter = `${tiles.map((_, i) => `[${i}:v]`).join('')}xstack=inputs=${tiles.length}:layout=${layout}:fill=black[out]`;
    args.push('-filter_complex', filter, '-map', '[out]', '-frames:v', '1', '-y', out);
    await run(ffmpeg, args, { signal });
  }
  for (const tile of tiles) { await unlink(tile).catch(() => {}); await unlink(`${tile}.txt`).catch(() => {}); }
  return { path: out, width: width * TILE.width, height: Math.ceil(tiles.length / width) * (TILE.height + TILE.labelHeight), frames: tiles.length, sha256: await sha256File(out) };
}

/** Crop one image. */
export async function cropImage(ffmpeg, { input, out, region, signal }) {
  const { x, y, w, h } = region;
  if (![x, y, w, h].every((v) => Number.isFinite(Number(v))) || Number(w) <= 0 || Number(h) <= 0) {
    throw new Error('нужны числовые x, y, w, h (w,h > 0)');
  }
  await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', input, '-vf', `crop=${Math.trunc(w)}:${Math.trunc(h)}:${Math.trunc(x)}:${Math.trunc(y)}`, '-frames:v', '1', '-y', out], { signal });
  return { path: out, region: { x, y, w, h }, sha256: await sha256File(out) };
}

/** PSNR/SSIM between two same-size images. */
export async function compareImages(ffmpeg, { a, b, signal }) {
  if (a === b) return { psnr: null, ssim: 1, identical: true };
  const psnr = await run(ffmpeg, ['-hide_banner', '-i', a, '-i', b, '-lavfi', '[0:v][1:v]psnr', '-f', 'null', '-'], { signal });
  const ssim = await run(ffmpeg, ['-hide_banner', '-i', a, '-i', b, '-lavfi', '[0:v][1:v]ssim', '-f', 'null', '-'], { signal });
  const p = /average:([0-9.]+|inf)/.exec(psnr.stderr);
  const s = /All:([0-9.]+)/.exec(ssim.stderr);
  return {
    psnr: p ? (p[1] === 'inf' ? null : Number(p[1])) : null,
    ssim: s ? Number(s[1]) : null,
    identical: p ? p[1] === 'inf' : false,
  };
}

/** Draw the safe-zone box and guides on a still. */
export async function safeZone(ffmpeg, { input, out, width, height, margins, signal }) {
  const w = Number(width);
  const h = Number(height);
  if (!w || !h) throw new Error('нужны width и height кадра');
  const m = { left: Math.round(w * 0.0583), right: Math.round(w * 0.0583), top: Math.round(h * 0.05), bottom: Math.round(h * 0.05), ...margins };
  const innerW = w - m.left - m.right;
  const innerH = h - m.top - m.bottom;
  const boxes = [
    `drawbox=x=${m.left}:y=${m.top}:w=${innerW}:h=${innerH}:color=red@0.9:t=3`,
    `drawbox=x=${Math.round(w / 2)}:y=0:w=1:h=${h}:color=yellow@0.5:t=1`,
    `drawbox=x=0:y=${Math.round(h / 2)}:w=${w}:h=1:color=yellow@0.5:t=1`,
    `drawtext=fontfile=${DEFAULT_FONT}:text='${m.left},${m.top} ${innerW}x${innerH}':fontcolor=red:fontsize=18:x=${m.left + 6}:y=${m.top + 6}`,
  ];
  await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', input, '-vf', boxes.join(','), '-frames:v', '1', '-y', out], { signal });
  return { path: out, frame: { width: w, height: h }, safe: { x: m.left, y: m.top, w: innerW, h: innerH }, sha256: await sha256File(out) };
}
