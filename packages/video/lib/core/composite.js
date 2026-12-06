import { mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { exists, runAllowFail, writeJsonAtomic } from './util.js';
import { runJob } from './runner.js';
import { loadProject } from './project.js';
import { probeMedia } from './frames.js';
import {
  MatteError, PACKAGE_ROOT, DEFAULT_OUT_ROOT, DEFAULT_MEDIA_ROOT,
  resolveMediaPath, sha256FileStream,
} from './matte.js';

export const COMPOSITE_MODE = ['dry-run', 'run', 'probe'];
export const COMPOSITE_LIMITS = { memoryMax: '4G', cpuQuota: '500%' };

function isUnderConfiguredRoot(path, roots = []) {
  const absolute = resolve(path);
  return roots.filter(Boolean).some((root) => {
    const rel = relative(resolve(root), absolute);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  });
}

function refusal(code, message, details = {}) {
  return { ok: false, action: 'media.composite', code, reason: message, details };
}

function cleanVersion(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new MatteError('VERSION_INVALID', 'version должен состоять из A-Z a-z 0-9 . _ -');
  }
  return value;
}

function numberFps(rate) {
  if (typeof rate === 'number') return rate;
  const text = String(rate ?? '');
  if (text.includes('/')) {
    const [a, b] = text.split('/').map(Number);
    return b ? a / b : null;
  }
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function parseJsonWithBigInt(text) {
  const value = JSON.parse(text);
  const match = /"input_mtime_ns"\s*:\s*(\d+)/.exec(text);
  if (match) value.input_mtime_ns = BigInt(match[1]);
  return value;
}

function stringifyBigInts(value) {
  return JSON.stringify(value, (key, item) => (typeof item === 'bigint' ? `__BIGINT__${item}` : item))
    .replace(/"__BIGINT__(\d+)"/g, '$1');
}

async function fileStat(path) {
  return stat(path, { bigint: true });
}

async function countMasks(dir) {
  const entries = await readdir(dir);
  return entries.filter((name) => /^[0-9]{5}\.png$/.test(name)).length;
}

async function compositeScriptFor({ projectDir, lectureDir, config }) {
  if (config.compositeScript) {
    const script = resolve(config.compositeScript);
    if (!(await exists(script))) throw new MatteError('COMPOSITE_SCRIPT', `composite.py не найден: ${script}`);
    return script;
  }
  const candidates = [
    join(lectureDir, 'edit', 'composite.py'),
    join(lectureDir, '..', 'edit', 'composite.py'),
    join(projectDir, 'edit', 'composite.py'),
  ];
  for (const candidate of candidates) {
    const script = resolve(candidate);
    if (await exists(script)) return script;
  }
  throw new MatteError('COMPOSITE_SCRIPT', `composite.py не найден рядом с ${lectureDir}; задайте config.compositeScript`);
}

function maskManifestFromProvenance(provenance, { speakerPath, speakerBytes, speakerMtimeNs, count, fps }) {
  const params = provenance.params ?? {};
  return {
    input_video: speakerPath,
    input_size_bytes: speakerBytes,
    input_mtime_ns: speakerMtimeNs,
    frames: count,
    fps: Math.round(Number(fps)),
    device: provenance.provider === 'CUDAExecutionProvider' ? 'cuda' : 'unknown',
    session_providers: provenance.session_providers ?? [],
    matte_size: params.input_size,
    crop720: params.crop720,
    generated_by: 'media.matte',
    source_sha256: provenance.source?.sha256 ?? null,
    masks_sha256: provenance.masks_sha256_combined ?? null,
  };
}

/**
 * Resolve composite inputs, validate the matte manifest and build a scratch
 * lecture.json whose work/slides/final point only into the bundle out dir.
 */
export async function loadCompositeSpec({ project, lecture, slides, speaker, masks, out, version, tailSeconds, overwrite = false, config = {} } = {}) {
  let loaded = null;
  if (project) {
    loaded = await loadProject(project, config);
    if (!loaded.exists) throw new MatteError('PROJECT_NOT_FOUND', `project.json не найден: ${loaded.projectPath}`);
  }
  const lecturePath = lecture ? resolve(lecture) : loaded?.resolved?.lecture;
  if (!lecturePath) throw new MatteError('LECTURE_REQUIRED', 'нужен project.json или lecture.json');
  if (!(await exists(lecturePath))) throw new MatteError('LECTURE_NOT_FOUND', `lecture.json не найден: ${lecturePath}`);
  const lectureDir = dirname(lecturePath);
  const projectDir = loaded?.projectDir ?? lectureDir;
  const data = JSON.parse(await readFile(lecturePath, 'utf8'));
  const projectJson = loaded?.project ?? null;
  const mediaRoot = config.mediaRoot ?? DEFAULT_MEDIA_ROOT;

  const sourcePath = data.source ? resolveMediaPath(data.source, { project: projectJson, baseDir: lectureDir, mediaRoot }) : null;
  const picturePath = data.picture ? resolveMediaPath(data.picture, { project: projectJson, baseDir: lectureDir, mediaRoot }) : sourcePath;
  if (!picturePath) throw new MatteError('PICTURE_MISSING', 'в lecture.json нет source/picture');
  const workPath = data.work
    ? resolveMediaPath(data.work, { project: projectJson, baseDir: lectureDir, mediaRoot })
    : join(projectDir, 'work');
  const pictureStem = basename(picturePath).replace(/\.[^.]+$/, '');
  const slidesPath = slides ? resolve(slides) : join(projectDir, 'out', 'lecture-slides.mp4');
  const speakerPath = speaker
    ? resolveMediaPath(speaker, { project: projectJson, baseDir: lectureDir, mediaRoot })
    : join(workPath, `${pictureStem} — монтаж (зелёный фон).mov`);
  const masksPath = masks
    ? resolveMediaPath(masks, { project: projectJson, baseDir: lectureDir, mediaRoot })
    : join(workPath, data.rvm?.matteDir ?? 'rvm-matte-v1');
  const outRoot = resolve(config.outRoot ?? DEFAULT_OUT_ROOT);
  const outPath = out ? resolve(out) : join(outRoot, 'media', cleanVersion(version ?? `composite-${Date.now()}`), 'final.mp4');
  const outDir = dirname(outPath);
  const protectedRoots = [mediaRoot, ...(Array.isArray(config.protectedOutputRoots) ? config.protectedOutputRoots : [])];
  if (isUnderConfiguredRoot(outDir, protectedRoots)) {
    throw new MatteError('OUT_PROTECTED_ROOT', 'каталог результата попадает в защищённый корень исходных данных');
  }
  if (!outDir.startsWith(`${outRoot}/media/`)) {
    throw new MatteError('OUT_LAYOUT', `результат должен быть внутри ${join(outRoot, 'media')}`);
  }
  for (const [name, path] of [['slides', slidesPath], ['speaker', speakerPath]]) {
    if (!(await exists(path))) throw new MatteError(`${name.toUpperCase()}_NOT_FOUND`, `${name} не найден: ${path}`);
  }
  if (!(await exists(masksPath))) throw new MatteError('MASKS_NOT_FOUND', `каталог масок не найден: ${masksPath}`);
  if (!(await exists(picturePath))) throw new MatteError('PICTURE_NOT_FOUND', `picture не найден: ${picturePath}`);

  const slidesProbe = await probeMedia(config.ffprobe ?? 'ffprobe', slidesPath);
  const speakerProbe = await probeMedia(config.ffprobe ?? 'ffprobe', speakerPath);
  const fps = Number(data.fps ?? speakerProbe.fps ?? slidesProbe.fps ?? 30);
  const tail = Number(tailSeconds ?? data.tailSeconds ?? 0);
  if (!Number.isFinite(tail) || tail < 0) throw new MatteError('TAIL_INVALID', 'tailSeconds должен быть >= 0');
  if (!speakerProbe.duration || !slidesProbe.duration) throw new MatteError('PROBE_FAILED', 'не удалось прочитать длительность slides/speaker');
  const expectedSlides = speakerProbe.duration + tail;
  if (Math.abs(slidesProbe.duration - expectedSlides) > 0.05) {
    throw new MatteError('SLIDES_DURATION', `slides ${slidesProbe.duration.toFixed(3)} с != speaker ${speakerProbe.duration.toFixed(3)} + tail ${tail}: ${expectedSlides.toFixed(3)} с`);
  }

  const intervals = (data.speakerHideIntervals ?? []).filter((interval) => Number(interval.end) <= speakerProbe.duration + 1e-6);
  const droppedIntervals = (data.speakerHideIntervals ?? []).length - intervals.length;
  const rawManifestPath = join(masksPath, 'manifest.json');
  let manifest;
  if (await exists(rawManifestPath)) {
    manifest = parseJsonWithBigInt(await readFile(rawManifestPath, 'utf8'));
  } else {
    const provenanceCandidates = [join(masksPath, 'provenance.json'), join(dirname(masksPath), 'provenance.json')];
    let provenancePath = null;
    for (const candidate of provenanceCandidates) if (await exists(candidate)) { provenancePath = candidate; break; }
    if (!provenancePath) {
      throw new MatteError('MASKS_MANIFEST_MISSING', `нет ${rawManifestPath} и provenance.json; сгенерируйте маски через media.matte`);
    }
    if (isUnderConfiguredRoot(masksPath, protectedRoots)) {
      throw new MatteError('MASKS_READONLY', 'нельзя создавать manifest в защищённом корне исходных данных');
    }
    const provenance = JSON.parse(await readFile(provenancePath, 'utf8'));
    const count = await countMasks(masksPath);
    if (Number(provenance.masks) !== count) {
      throw new MatteError('MASKS_INCOMPLETE', `provenance сообщает ${provenance.masks} масок, найдено ${count}`);
    }
    const speakerStat = await fileStat(speakerPath);
    manifest = maskManifestFromProvenance(provenance, {
      speakerPath: await realpath(speakerPath),
      speakerBytes: Number(speakerStat.size),
      speakerMtimeNs: speakerStat.mtimeNs,
      count,
      fps,
    });
    await writeFile(rawManifestPath, stringifyBigInts(manifest) + '\n', 'utf8');
  }

  const speakerResolved = await realpath(speakerPath);
  const manifestInput = await realpath(manifest.input_video).catch(() => null);
  if (manifestInput !== speakerResolved) {
    throw new MatteError('MASKS_INPUT_MISMATCH', `manifest.input_video ${manifest.input_video} != speaker ${speakerResolved}`);
  }
  const speakerStat = await fileStat(speakerPath);
  if (Number(manifest.input_size_bytes) !== Number(speakerStat.size)) {
    throw new MatteError('MASKS_STALE', 'маски устарели: размер speaker cut изменился');
  }
  if (BigInt(manifest.input_mtime_ns) !== speakerStat.mtimeNs) {
    throw new MatteError('MASKS_STALE', 'маски устарели: mtime speaker cut изменился');
  }
  if (manifest.device !== 'cuda' || !Array.isArray(manifest.session_providers) || manifest.session_providers[0] !== 'CUDAExecutionProvider') {
    throw new MatteError('MASKS_PROVIDER', 'маски сгенерированы не CUDAExecutionProvider');
  }
  const maskCount = await countMasks(masksPath);
  if (Number(manifest.frames) !== maskCount || !(await exists(join(masksPath, '00000.png'))) || !(await exists(join(masksPath, `${String(maskCount - 1).padStart(5, '0')}.png`)))) {
    throw new MatteError('MASKS_INCOMPLETE', `в ${masksPath} ${maskCount} масок, manifest.frames=${manifest.frames}`);
  }
  const matteSize = data.rvm?.inputSize ?? [800, 960];
  if (JSON.stringify(manifest.matte_size) !== JSON.stringify(matteSize)) {
    throw new MatteError('MASKS_SIZE', `matte_size ${JSON.stringify(manifest.matte_size)} != lecture ${JSON.stringify(matteSize)}`);
  }
  if (JSON.stringify(manifest.crop720) !== JSON.stringify(data.rvm?.crop720)) {
    throw new MatteError('MASKS_CROP', `crop720 ${JSON.stringify(manifest.crop720)} != lecture ${JSON.stringify(data.rvm?.crop720)}`);
  }
  if (Number(manifest.fps) !== Math.round(fps)) {
    throw new MatteError('MASKS_FPS', `manifest.fps=${manifest.fps} != lecture fps=${fps}`);
  }
  const matteDuration = Number(manifest.frames) / Number(manifest.fps);
  if (Math.abs(matteDuration - speakerProbe.duration) > 0.05) {
    throw new MatteError('MASKS_DURATION', `маски ${matteDuration.toFixed(3)} с != speaker ${speakerProbe.duration.toFixed(3)} с`);
  }

  const scriptPath = await compositeScriptFor({ projectDir, lectureDir, config });
  return {
    lecturePath, lectureDir, projectDir, data, project: projectJson,
    sourcePath, picturePath, pictureStem, workPath, slidesPath, speakerPath, masksPath, mediaRoot,
    outPath, outRoot, fps, tail, intervals, droppedIntervals,
    slidesProbe, speakerProbe, manifest, maskCount, scriptPath,
  };
}

/** Build a scratch lecture/project so composite.py writes only into out/media. */
export async function prepareCompositeScratch(spec, { finalPath = null } = {}) {
  const outDir = dirname(spec.outPath);
  const scratchDir = join(outDir, 'scratch');
  const scratchOut = join(scratchDir, 'out');
  const scratchWork = join(scratchDir, 'work');
  await rm(scratchDir, { recursive: true, force: true });
  await mkdir(scratchOut, { recursive: true });
  await mkdir(scratchWork, { recursive: true });
  await symlink(spec.slidesPath, join(scratchOut, 'lecture-slides.mp4'));
  const cutName = `${spec.pictureStem} — монтаж (зелёный фон).mov`;
  await symlink(await realpath(spec.speakerPath), join(scratchWork, cutName));
  const data = {
    ...spec.data,
    source: spec.sourcePath,
    picture: spec.picturePath,
    work: scratchWork,
    final: finalPath ?? spec.outPath,
    tailSeconds: spec.tail,
    speakerHideIntervals: spec.intervals,
    openingTitleOverride: null,
    rvm: { ...(spec.data.rvm ?? {}), matteDir: spec.masksPath },
  };
  if (data.audio) data.audio = resolveMediaPath(data.audio, { baseDir: spec.lectureDir, mediaRoot: spec.mediaRoot });
  const scratchLecture = join(scratchDir, 'lecture.json');
  await writeJsonAtomic(scratchLecture, data);
  return { scratchDir, scratchLecture, scratchWork, scratchOut, cutName, data };
}

export async function dryRunComposite(spec, { python = 'python3', config = {} } = {}) {
  const dryFinal = `${spec.outPath}.dry-run-not-written.mp4`;
  await rm(dryFinal, { force: true });
  const prepared = await prepareCompositeScratch(spec, { finalPath: dryFinal });
  const result = await runAllowFail(python, [spec.scriptPath, prepared.scratchLecture, '--dry-run', '--matte-dir', spec.masksPath], {
    cwd: dirname(spec.scriptPath), timeoutMs: 180000,
  });
  if (result.code !== 0) {
    throw new MatteError('COMPOSITE_DRY_RUN', `composite.py --dry-run завершился с кодом ${result.code}: ${String(result.stderr).trim().slice(-800)}`);
  }
  return {
    ok: true, action: 'media.composite', mode: 'dry-run',
    lecture: spec.lecturePath, slides: spec.slidesPath, speaker: spec.speakerPath,
    masks: spec.masksPath, out: spec.outPath, script: spec.scriptPath,
    duration: Number((spec.speakerProbe.duration + spec.tail).toFixed(3)),
    fps: spec.fps, tail: spec.tail, frames: Number(spec.manifest.frames),
    dropped_intervals: spec.droppedIntervals,
    graph: String(result.stdout).trim(),
    scratch: prepared.scratchDir,
  };
}

function parseFfmpegProgress(line, totalFrames, fps) {
  const frameMatch = /frame=\s*(\d+)/.exec(line);
  if (frameMatch) return `${Number(frameMatch[1])}/${totalFrames}`;
  const timeMatch = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
  if (timeMatch) {
    const seconds = Number(timeMatch[1]) * 3600 + Number(timeMatch[2]) * 60 + Number(timeMatch[3]);
    return `${Math.round(seconds * fps)}/${totalFrames}`;
  }
  return null;
}


/** Force delivery colour: yuv420p + tv range; composite.py follows the full-range source. */
async function ensureDeliveryColor(path, { config = {} } = {}) {
  const data = await ffprobeJson(path);
  const video = (data.streams ?? []).find((stream) => stream.codec_type === 'video');
  if (!video) throw new MatteError('QC_NO_VIDEO', `в ${path} нет видеопотока`);
  const before = { pix_fmt: video.pix_fmt ?? null, color_range: video.color_range ?? null };
  if (before.pix_fmt === 'yuv420p' && before.color_range === 'tv') {
    return { changed: false, before, after: before };
  }
  const inRange = before.color_range === 'pc' || String(before.pix_fmt ?? '').startsWith('yuvj') ? 'pc' : 'tv';
  const tmp = `${path}.tv-${process.pid}.mp4`;
  const result = await runAllowFail('ffmpeg', [
    '-v', 'error', '-i', path,
    '-map', '0:v:0', '-map', '0:a?',
    '-vf', `scale=in_range=${inRange}:out_range=tv,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '16',
    '-pix_fmt', 'yuv420p', '-color_range', 'tv',
    '-colorspace', 'bt470bg', '-color_primaries', 'bt470bg',
    '-c:a', 'copy', '-movflags', '+faststart', '-y', tmp,
  ], { timeoutMs: 3600000 });
  if (result.code !== 0) {
    await rm(tmp, { force: true }).catch(() => {});
    throw new MatteError('COLOR_FIX', `не удалось перекодировать в yuv420p/tv: ${String(result.stderr).trim().slice(-800)}`);
  }
  await rename(tmp, path);
  const check = await ffprobeJson(path);
  const fixed = (check.streams ?? []).find((stream) => stream.codec_type === 'video');
  return { changed: true, before, after: { pix_fmt: fixed?.pix_fmt ?? null, color_range: fixed?.color_range ?? null } };
}

export async function runComposite(spec, { python = 'python3', config = {}, overwrite = false, onProgress = () => {}, signal } = {}) {
  if (await exists(spec.outPath)) {
    if (!overwrite) throw new MatteError('OUT_EXISTS', `результат уже существует: ${spec.outPath}; передайте overwrite: true или новую version`);
    await rm(spec.outPath, { force: true });
  }
  const prepared = await prepareCompositeScratch(spec);
  const totalFrames = Math.round((spec.speakerProbe.duration + spec.tail) * spec.fps);
  const runtimeMaxSec = Math.min(7200, Math.max(600, Math.ceil((spec.speakerProbe.duration + spec.tail) * 3 + 120)));
  const result = await runJob({
    keyInputs: null,
    gpu: false,
    command: python,
    args: [spec.scriptPath, prepared.scratchLecture, '--matte-dir', spec.masksPath],
    cwd: dirname(spec.scriptPath),
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
    limits: { ...COMPOSITE_LIMITS, runtimeMaxSec },
    timeoutMs: runtimeMaxSec * 1000,
    artifacts: [spec.outPath],
    onProgress: (line) => {
      const progress = parseFfmpegProgress(line, totalFrames, spec.fps);
      if (progress) onProgress(progress);
    },
    config,
    signal,
  });
  if (!(await exists(spec.outPath))) throw new MatteError('OUTPUT_MISSING', `composite.py не создал ${spec.outPath}`);
  const colorFix = await ensureDeliveryColor(spec.outPath, { config });
  const qc = await probeComposite(spec.outPath, { config, expectedDuration: spec.speakerProbe.duration + spec.tail, fps: spec.fps });
  await writeJsonAtomic(join(dirname(spec.outPath), 'qc.json'), qc);
  return {
    ok: qc.ok, action: 'media.composite', mode: 'run',
    out: spec.outPath, duration: qc.duration, frames: qc.frames, fps: qc.fps,
    pix_fmt: qc.pix_fmt, color_range: qc.color_range, audio: qc.audio,
    qc_path: join(dirname(spec.outPath), 'qc.json'), color_fix: colorFix,
    qc, jobMs: result.ms, cached: false,
  };
}

async function ffprobeJson(path) {
  const result = await runAllowFail('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path], { timeoutMs: 120000 });
  if (result.code !== 0) throw new MatteError('PROBE_FAILED', `ffprobe ${path}: ${String(result.stderr).trim().slice(-500)}`);
  return JSON.parse(result.stdout);
}

export async function probeComposite(path, { config = {}, expectedDuration = null, fps = null, qcDir: qcDirectory = null } = {}) {
  if (!path || !(await exists(path))) throw new MatteError('OUT_NOT_FOUND', `результат не найден: ${path}`);
  const data = await ffprobeJson(path);
  const video = (data.streams ?? []).find((stream) => stream.codec_type === 'video');
  const audio = (data.streams ?? []).find((stream) => stream.codec_type === 'audio');
  if (!video) throw new MatteError('QC_NO_VIDEO', `в ${path} нет видеопотока`);
  const duration = Number(data.format?.duration ?? 0);
  const videoDuration = Number(video.duration ?? duration);
  const audioDuration = audio ? Number(audio.duration ?? duration) : 0;
  const videoFps = numberFps(video.r_frame_rate) ?? fps ?? 30;
  const frames = Number(video.nb_frames ?? Math.round(duration * videoFps));
  const expectedFps = Number(fps ?? videoFps);
  const expected = expectedDuration ?? duration;
  const startDelta = audio ? Math.abs(Number(video.start_time ?? 0) - Number(audio.start_time ?? 0)) : null;
  const endDelta = audio ? Math.abs(Number(video.start_time ?? 0) + videoDuration - (Number(audio.start_time ?? 0) + audioDuration)) : null;
  const decode = await runAllowFail('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-'], { timeoutMs: 600000 });
  const decodeOk = decode.code === 0 && !String(decode.stderr).trim();
  const pixFmt = video.pix_fmt ?? null;
  const colorRange = video.color_range ?? null;
  const pixFmtOk = pixFmt === 'yuv420p' && colorRange === 'tv';
  const warnings = [];
  if (pixFmt !== 'yuv420p' || colorRange !== 'tv') warnings.push(`pix_fmt=${pixFmt}, color_range=${colorRange}: нужен yuv420p/tv`);
  if (!audio) warnings.push('нет аудиопотока');
  if (!decodeOk) warnings.push('полный decode не прошёл');
  if (Math.abs(duration - expected) > 0.1) warnings.push(`длительность ${duration.toFixed(3)} != ожидаемой ${Number(expected).toFixed(3)}`);
  const framesOk = Math.abs(frames - Math.round(expected * expectedFps)) <= 1;
  if (!framesOk) warnings.push(`кадров ${frames}, ожидалось ${Math.round(expected * expectedFps)}`);
  const syncOk = audio ? startDelta !== null && endDelta !== null && startDelta <= 0.1 && endDelta <= 0.1 : false;
  if (audio && !syncOk) warnings.push(`A/V расхождение: start ${startDelta?.toFixed(3)} с, end ${endDelta?.toFixed(3)} с`);
  const qcDir = qcDirectory ?? join(dirname(path), 'qc');
  await rm(qcDir, { recursive: true, force: true });
  await mkdir(qcDir, { recursive: true });
  const checkpoints = [0, Math.max(0, duration * 0.25), Math.max(0, duration / 2), Math.max(0, duration * 0.75), Math.max(0, duration - 0.05)];
  const framesOut = [];
  for (const [index, at] of checkpoints.entries()) {
    const target = join(qcDir, `frame-${index}-${at.toFixed(2).replace('.', '_')}.png`);
    const result = await runAllowFail('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', path, '-frames:v', '1', '-y', target], { timeoutMs: 120000 });
    if (result.code === 0 && (await exists(target))) framesOut.push({ at: Number(at.toFixed(3)), path: target });
  }
  const ok = Boolean(audio && decodeOk && framesOk && syncOk && pixFmtOk && Math.abs(duration - expected) <= 0.1);
  return {
    ok, path, duration: Number(duration.toFixed(3)), video_duration: Number(videoDuration.toFixed(3)),
    audio_duration: audio ? Number(audioDuration.toFixed(3)) : null, frames, fps: Number(expectedFps.toFixed(3)),
    width: video.width, height: video.height, pix_fmt: pixFmt, pix_fmt_ok: pixFmtOk,
    color_range: colorRange,
    video_codec: video.codec_name, audio: audio ? {
      codec: audio.codec_name, channels: audio.channels, sample_rate: Number(audio.sample_rate),
      duration: Number(audioDuration.toFixed(3)),
    } : null,
    start_delta: startDelta === null ? null : Number(startDelta.toFixed(3)),
    end_delta: endDelta === null ? null : Number(endDelta.toFixed(3)),
    av_duration_delta: audio ? Number(Math.abs(videoDuration - audioDuration).toFixed(3)) : null,
    sync_ok: syncOk, frames_ok: framesOk, decode_ok: decodeOk,
    checkpoints: framesOut, warnings,
    checked_at: new Date().toISOString(),
  };
}
