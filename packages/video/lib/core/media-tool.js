import { stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  MatteError, DEFAULT_RVM_PYTHON, DEFAULT_MAX_FRAMES, DEFAULT_OUT_ROOT,
  loadMatteSpec, runMatte, preflightRvm, normalizeSegments,
} from './matte.js';
import {
  loadCompositeSpec, dryRunComposite, runComposite, probeComposite,
} from './composite.js';
import { probeMedia } from './frames.js';
import { sha256FileStream } from './matte.js';
import { writeJsonAtomic } from './util.js';
import { denyWithoutPermission } from './permissions.js';

function isWithin(path, root) {
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function refusal(action, code, message, details = {}) {
  return { ok: false, action, allowed: false, code, reason: message, details };
}

function refusalFrom(error, action) {
  if (error instanceof MatteError) return refusal(action, error.code, error.message, error.details);
  return refusal(action, 'INTERNAL', String(error?.message ?? error));
}

function asJson(value, name) {
  if (value === undefined || value === null || typeof value === 'object') return value;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { throw new MatteError('RANGE_INVALID', `${name}: некорректный JSON`); }
  }
  throw new MatteError('RANGE_INVALID', `${name}: ожидался объект или массив`);
}

function cleanVersion(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new MatteError('VERSION_INVALID', 'version должен состоять из A-Z a-z 0-9 . _ -');
  }
  return value;
}

async function probeArtifactCompat(cfg, input) {
  const info = await probeMedia(cfg.ffprobe, input);
  const size = await stat(input);
  return { path: input, sha256: await sha256FileStream(input), bytes: size.size, duration: info.duration ?? null, probe: info };
}

/** Plain tool factory: wrapped by defineTool in index.js and directly testable. */
export function createMediaTool({ cfg, startJob } = {}) {
  if (typeof startJob !== 'function') throw new Error('createMediaTool требует startJob');

  async function compositeAction(args, exec) {
    const mode = args.mode ?? 'run';
    if (!['run', 'dry-run', 'probe'].includes(mode)) {
      return refusal('media.composite', 'MODE_INVALID', `неизвестный mode: ${mode}`);
    }
    if (mode === 'probe') {
      if (!args.out) return refusal('media.composite', 'OUT_REQUIRED', 'media.composite probe требует out');
      try {
        const out = resolve(args.out);
        const protectedRoots = [cfg.mediaRoot, ...(Array.isArray(cfg.protectedOutputRoots) ? cfg.protectedOutputRoots : [])].filter(Boolean);
        const isProtected = protectedRoots.some((root) => isWithin(out, root));
        const qcDir = isProtected
          ? join(resolve(cfg.outRoot ?? DEFAULT_OUT_ROOT), 'qc', 'external', basename(out).replace(/[^\w.-]+/g, '-'))
          : undefined;
        const qc = await probeComposite(out, { config: cfg, qcDir });
        const qcPath = isProtected ? null : join(dirname(out), 'qc.json');
        if (qcPath) await writeJsonAtomic(qcPath, qc);
        return { ok: qc.ok, action: 'media.composite', mode: 'probe', out, qc_path: qcPath, qc };
      } catch (error) {
        return refusalFrom(error, 'media.composite');
      }
    }
    let version;
    try {
      version = cleanVersion(args.version ?? `composite-${Date.now()}`);
    } catch (error) {
      return refusalFrom(error, 'media.composite');
    }
    let spec;
    try {
      spec = await loadCompositeSpec({
        project: args.project, lecture: args.lecture, slides: args.slides,
        speaker: args.speaker, masks: args.masks, out: args.out, version,
        tailSeconds: args.tailSeconds, overwrite: Boolean(args.overwrite), config: cfg,
      });
      if (mode === 'dry-run') {
        return await dryRunComposite(spec, { python: cfg.python3 ?? 'python3', config: cfg });
      }
      return startJob({
        exec, kind: 'video', label: `media.composite ${version}`,
        work: async ({ job, signal }) => {
          job.updateProgress('0%');
          const result = await runComposite(spec, {
            python: cfg.python3 ?? 'python3', config: cfg,
            overwrite: Boolean(args.overwrite), onProgress: (value) => job.updateProgress(value), signal,
          });
          job.updateProgress('100%');
          return { ...result, version };
        },
      });
    } catch (error) {
      return refusalFrom(error, 'media.composite');
    }
  }

  return {
    name: 'media',
    description: 'Медиа: probe (ffprobe), matte (RVM MobileNetV3 на CUDA), composite (сборка спикера и слайдов через штатный composite.py, QC), audio — заглушка.',
    parameters: {
      action: { type: 'string', required: true, enum: ['matte', 'composite', 'audio', 'probe'], description: 'Операция.' },
      mode: { type: 'string', enum: ['run', 'dry-run', 'probe'], description: 'Для composite: run (сборка), dry-run (проверка входов и графа), probe (QC готового файла).' },
      input: { type: 'string', description: 'Входной файл для probe.' },
      project: { type: 'string', description: 'Путь к project.json или каталогу видео.' },
      lecture: { type: 'string', description: 'Путь к lecture.json с блоком rvm.' },
      source: { type: 'string', description: 'Переопределить исходное видео из lecture.json (matte).' },
      slides: { type: 'string', description: 'Путь к slides mp4 (по умолчанию project/out/lecture-slides.mp4).' },
      speaker: { type: 'string', description: 'Путь к speaker cut (по умолчанию work/<picture> — монтаж (зелёный фон).mov).' },
      masks: { type: 'string', description: 'Каталог масок RVM (по умолчанию work/rvm.matteDir).' },
      out: { type: 'string', description: 'Путь результата composite; по умолчанию out/media/<version>/final.mp4.' },
      range: { type: 'json', description: 'Диапазон matte: {startSeconds, frames} или {startFrame, frames}.' },
      segments: { type: 'json', description: 'EDL-сегменты matte: [{startSeconds, frames}, ...]; state сбрасывается на каждом.' },
      version: { type: 'string', description: 'Версия результата: out/media/<version>.' },
      device: { type: 'string', enum: ['cuda', 'cpu'], description: 'cpu запрещён: matte работает только на CUDA.' },
      overwrite: { type: 'boolean', description: 'Перезаписать существующие маски или final этой версии.' },
      allowFull: { type: 'boolean', description: 'Разрешить больше лимита кадров (для полного matte).' },
      tailSeconds: { type: 'number', description: 'Переопределить tailSeconds для короткого composite.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => [{
        type: 'text',
        text: value?.jobId ? value.message : value?.reason ?? `media.${args.action}: ${value?.ok ? 'ok' : 'failed'}`,
      }],
    },
    async execute(args, exec) {
      if (args.action === 'probe') {
        if (!args.input) throw new Error('media.probe требует input');
        const item = await probeArtifactCompat(cfg, args.input);
        return { ok: true, action: 'probe', artifact: { path: item.path, sha256: item.sha256, bytes: item.bytes, duration: item.duration }, probe: item.probe };
      }
      if (args.action === 'composite') return compositeAction(args, exec);
      if (args.action !== 'matte') return denyWithoutPermission(exec?.agent, `media.${args.action}`);
      if (args.device === 'cpu') {
        return refusal('media.matte', 'CPU_FORBIDDEN', 'media.matte требует CUDAExecutionProvider; CPU-only запуск запрещён', { device: 'cpu' });
      }
      let spec;
      try {
        const range = asJson(args.range, 'range');
        const segments = asJson(args.segments, 'segments');
        spec = await loadMatteSpec({ project: args.project, lecture: args.lecture, source: args.source, config: cfg });
        const plan = normalizeSegments({
          range, segments, fps: spec.sourceProbe.fps,
          maxFrames: cfg.maxFrames ?? DEFAULT_MAX_FRAMES, allowFull: Boolean(args.allowFull),
        });
        const preflight = await preflightRvm({
          python: cfg.rvmPython ?? DEFAULT_RVM_PYTHON, weightsPath: spec.weightsPath, config: cfg,
        });
        spec.preflight = preflight;
        const version = cleanVersion(args.version ?? (spec.project?.current ? `${spec.project.current}-matte` : `matte-${Date.now()}`));
        const planSummary = { segments: plan.segments, totalFrames: plan.totalFrames, stateResetFrameIndices: plan.stateResetFrameIndices };
        return startJob({
          exec, kind: 'video', label: `media.matte ${version}`,
          work: async ({ job, signal }) => {
            job.updateProgress(`0/${plan.totalFrames}`);
            const result = await runMatte({
              spec, range, segments, version, overwrite: Boolean(args.overwrite),
              allowFull: Boolean(args.allowFull), python: cfg.rvmPython ?? DEFAULT_RVM_PYTHON,
              config: cfg, maxFrames: cfg.maxFrames ?? DEFAULT_MAX_FRAMES,
              onProgress: (value) => job.updateProgress(value), signal,
            });
            job.updateProgress(`${plan.totalFrames}/${plan.totalFrames}`);
            return { ...result, version, plan: planSummary, preflight };
          },
        });
      } catch (error) {
        return refusalFrom(error, 'media.matte');
      }
    },
  };
}

export { DEFAULT_RVM_PYTHON };
