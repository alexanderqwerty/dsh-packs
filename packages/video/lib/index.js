import { join, resolve } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { buildVideoContext, loadProject } from './core/project.js';
import { loadRegistry } from './core/registry.js';
import { writeObservation, requireRegistry } from './core/qa.js';
import { prepareGate, recordGate, checkGate, latestReport } from './core/gate.js';
import { loadCatalog, searchCatalog, showCatalogItem } from './core/catalog.js';
import { auditEdl, loadJson } from './core/edl.js';
import { probeMedia, extractFrames, makeBoard, cropImage, compareImages, safeZone, parseTimes, DEFAULT_FONT } from './core/frames.js';
import { renderAllowed } from './core/permissions.js';
import { renderStill, renderVideo, renderPool, overlayVideo, probeArtifact, isoScan, frameDiff, chromeVersion, assertNoSystemChrome } from './core/render.js';
import { createMediaTool, DEFAULT_RVM_PYTHON } from './core/media-tool.js';
import { timecode } from './core/util.js';

export const name = 'tool-video';
export const inject = ['tools'];

const DEFAULTS = {
  brainRoot: process.env.DSH_VIDEO_BRAIN_ROOT ?? '',
  schemasRoot: process.env.DSH_VIDEO_SCHEMAS_ROOT ?? '',
  mediaRoot: process.env.DSH_VIDEO_MEDIA_ROOT ?? null,
  catalogPath: process.env.DSH_VIDEO_CATALOG_PATH ?? 'catalog.json',
  ffmpeg: process.env.DSH_VIDEO_FFMPEG ?? 'ffmpeg',
  ffprobe: process.env.DSH_VIDEO_FFPROBE ?? 'ffprobe',
  fontFile: process.env.DSH_VIDEO_FONT_FILE ?? DEFAULT_FONT,
  rvmPython: process.env.DSH_VIDEO_RVM_PYTHON ?? DEFAULT_RVM_PYTHON,
  outRoot: process.env.DSH_VIDEO_OUT_ROOT ?? undefined,
  compositeScript: process.env.DSH_VIDEO_COMPOSITE_SCRIPT ?? undefined,
  protectedOutputRoots: [],
  python3: process.env.DSH_VIDEO_PYTHON ?? 'python3',
};

function settings(config = {}) {
  const merged = { ...DEFAULTS, ...config };
  if (merged.catalogPath && !merged.catalogPath.startsWith('/')) {
    merged.catalogPath = join(merged.brainRoot || '.', merged.catalogPath);
  }
  return merged;
}

function json(value) {
  return JSON.stringify(value, null, 1);
}

function textRender(label) {
  return (args, value) => [{ type: 'text', text: `${label}: ${typeof value === 'string' ? value : json(value)}` }];
}

/** Start long work in the jobs registry; returns the tool-facing handle. */
function background(ctx, exec, kind, label, work) {
  const jobs = ctx.get('jobs');
  if (!jobs) throw new Error('нужен сервис jobs (dsh-jobs-local + dsh-tool-jobs)');
  if (!exec?.agent) throw new Error('фоновая задача требует агента-владельца');
  const id = jobs.start({
    kind,
    label,
    owner: exec.agent.id,
    toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
    run(job) {
      const controller = new AbortController();
      let cancelled = false;
      const done = (async () => {
        try {
          job.updateProgress('0%');
          const result = await work({ job, signal: controller.signal });
          return { status: 'completed', result: typeof result === 'string' ? result : json(result) };
        } catch (error) {
          return { status: cancelled ? 'killed' : 'failed', detail: String(error?.message ?? error).slice(0, 500) };
        }
      })();
      return {
        cancel(reason) {
          cancelled = true;
          controller.abort();
        },
        done,
      };
    },
  });
  return { jobId: String(id), status: 'running', message: `задача запущена: ${label}; результат — через job_output ${id}` };
}

function projectRegistry(project, config) {
  return loadRegistry(project.files.registry, join(config.schemasRoot, 'registry.v2.schema.json'));
}

const commonProject = {
  type: 'string',
  required: true,
  description: 'Путь к project.json или каталогу видео (в каталоге будет найден project.json).',
};

const jobOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      jobId: { type: 'string', required: true },
      status: { type: 'string', required: true },
      message: { type: 'string', required: true },
    },
  },
  render: (args, value) => [{ type: 'text', text: value.message ?? `job ${value.jobId ?? ''}: ${value.status ?? ''}` }],
};

export function apply(ctx, config) {
  const cfg = settings(config);

  ctx.tools.register(defineTool({
    name: 'video_context',
    description: 'Сводка по видео: project.json, реестр v2, проверки, Состояние.md, состояние мозга и отсутствующие активы. Ничего не пишет.',
    parameters: {
      project: commonProject,
      includeChecks: { type: 'boolean', description: 'Вернуть полный список проверок (по умолчанию да).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => [{
        type: 'text',
        text: value.ok
          ? `video ${value.project.id} (${value.project.current}): проверок ${value.registry.checks}, ` +
            `наблюдений ${value.registry.status?.total ?? 0} (open ${value.registry.status?.open ?? 0}), ` +
            `мозг ${value.brain.head?.slice(0, 8) ?? '?'}${value.brain.dirty ? `, грязен ${value.brain.dirty}` : ', чист'}, ` +
            `отсутствующих активов ${value.missingAssets.length}`
          : `video_context: ${value.errors.map((e) => e.message).join('; ')}`,
      }],
    },
    async execute(args, exec) {
      const value = await buildVideoContext(args.project, cfg);
      if (args.includeChecks === false) value.checks = [];
      return value;
    },
  }));

  ctx.tools.register(defineTool({
    name: 'qa',
    description: 'Гейт качества и реестр: prepare/record/check используют подключённую локальную проверку (если настроена); observe пишет реестр v2 с валидацией.',
    parameters: {
      action: { type: 'string', required: true, enum: ['prepare', 'record', 'check', 'observe'], description: 'prepare — создать отчёт; record — записать проверку; check — проверить отчёт; observe — записать наблюдение реестра.' },
      project: commonProject,
      report: { type: 'string', description: 'Путь к отчёту quality_gate; по умолчанию последний в qa/quality.' },
      checkId: { type: 'string', description: 'ID проверки для record (например V-FILE).' },
      status: { type: 'string', enum: ['passed', 'failed', 'not_applicable'], description: 'Результат проверки для record.' },
      note: { type: 'string', description: 'Конкретная заметка для record.' },
      evidence: { type: 'array', items: { type: 'string' }, description: 'Файлы-свидетельства для record (нужны для passed).' },
      phase: { type: 'string', enum: ['project', 'final'], description: 'Фаза отчёта (project|final).' },
      artifact: { type: 'string', description: 'Мастер-файл для final.' },
      inputs: { type: 'array', items: { type: 'string' }, description: 'Дополнительные входы в отпечаток отчёта.' },
      course: { type: 'string', description: 'Каталог курса (по умолчанию ищется вверх по дереву).' },
      allowOverlaps: { type: 'string', description: 'JSON допусков перекрытий для check.' },
      video: { type: 'string', description: 'Видео для observe.' },
      version: { type: 'string', description: 'Версия для observe.' },
      observation: { type: 'json', description: 'Наблюдение v2 для observe.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => [{
        type: 'text',
        text: value.ok
          ? `qa.${value.action}: ok${value.report ? `, отчёт ${value.report}` : ''}${value.status ? `, статус ${value.status}` : ''}${value.problems ? `, проблем ${value.problems.length}` : ''}${value.observation ? `, ${value.observation.id}` : ''}`
          : `qa.${value.action}: ${value.message}`,
      }],
    },
    async execute(args, exec) {
      const loaded = await loadProject(args.project, cfg);
      if (!loaded.exists) throw new Error(`project.json не найден: ${loaded.projectPath}`);
      const projectDir = loaded.projectDir;

      if (args.action === 'prepare') {
        const prepared = await prepareGate(cfg, {
          projectDir,
          courseDir: args.course ?? null,
          reportPath: args.report,
          phase: args.phase ?? 'project',
          artifact: args.artifact ?? null,
          inputs: args.inputs ?? [],
        }, exec);
        return {
          ok: true, action: 'prepare', report: prepared.reportPath,
          checks: (prepared.json.checks ?? []).map((c) => c.id),
          observations: (prepared.json.observations ?? []).length,
          message: `отчёт создан: ${prepared.reportPath}`,
        };
      }

      if (args.action === 'record') {
        if (!args.checkId) throw new Error('record требует checkId');
        if (!args.status) throw new Error('record требует status');
        if (!args.note || !args.note.trim()) throw new Error('record требует непустой note');
        const reportPath = args.report ?? await latestReport(projectDir);
        const recorded = await recordGate(cfg, {
          reportPath, checkId: args.checkId, status: args.status,
          note: args.note, evidence: args.evidence ?? [],
        }, exec);
        return { ok: true, action: 'record', report: reportPath, recorded: recorded.json.recorded, status: recorded.json.status, message: `${recorded.json.recorded}: ${recorded.json.status}` };
      }

      if (args.action === 'check') {
        const reportPath = args.report ?? await latestReport(projectDir);
        const checked = await checkGate(cfg, { reportPath, allowOverlaps: args.allowOverlaps, signal: exec.signal });
        const status = checked.json.status ?? (checked.ok ? 'passed' : 'failed');
        return {
          ok: checked.ok && status === 'passed', action: 'check', report: reportPath, status,
          problems: checked.json.problems ?? [], timeline: checked.json.timeline ?? null,
          message: status === 'passed' ? 'гейт пройден' : (checked.json.problems ?? []).slice(0, 8).join('; '),
        };
      }

      const project = {
        id: loaded.project.id, dir: projectDir,
        files: { lecture: loaded.resolved.lecture, graphics: loaded.resolved.graphics, registry: loaded.resolved.registry, history: loaded.resolved.history },
      };
      const registry = await projectRegistry(project, cfg);
      if (!registry.exists) throw new Error(`реестр не найден по пути ${registry.path}; пустой реестр не создаётся`);
      const written = await writeObservation(registry, args.observation);
      return { ok: true, action: 'observe', registryPath: registry.path, counts: written.counts, observation: written.observation, message: `наблюдение ${written.observation.id} записано` };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'frames',
    description: 'Кадры из готового mp4 (только чтение): extract, board, strip, crops, diff, safe-zone. Борд всегда с подписями времени и сцены. Рендер не запускает.',
    parameters: {
      action: { type: 'string', required: true, enum: ['extract', 'board', 'strip', 'crops', 'diff', 'safe-zone'], description: 'Действие с кадрами.' },
      input: { type: 'string', description: 'Путь к mp4 (extract/strip) или изображению (crops/safe-zone/diff A).' },
      imageA: { type: 'string', description: 'Первый кадр для diff.' },
      imageB: { type: 'string', description: 'Второй кадр для diff.' },
      times: { type: 'array', items: { type: 'string' }, description: 'Моменты: "12.5" или "00:12".' },
      entries: { type: 'array', items: { type: 'json' }, description: 'Для board: [{path,timecode,scene}].' },
      outDir: { type: 'string', description: 'Каталог результатов.' },
      out: { type: 'string', description: 'Путь результата (по умолчанию в outDir).' },
      cols: { type: 'integer', description: 'Колонок в борде (по умолчанию 4).' },
      region: { type: 'json', description: 'Для crops: {x,y,w,h}.' },
      scene: { type: 'string', description: 'Подпись сцены для борда.' },
      width: { type: 'integer', description: 'Ширина кадра для safe-zone.' },
      height: { type: 'integer', description: 'Высота кадра для safe-zone.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: textRender('frames') },
    async execute(args, exec) {
      const outDir = args.outDir ? resolve(args.outDir) : join(cfg.outRoot ?? process.cwd(), 'dsh-video-out');
      const fontFile = cfg.fontFile;
      if (args.action === 'extract') {
        if (!args.input) throw new Error('extract требует input');
        const times = parseTimes(args.times);
        if (times.length > 4) {
          return background(ctx, exec, 'video', `frames.extract ${args.input}`, async ({ job, signal }) => {
            const files = await extractFrames(cfg.ffmpeg, { input: args.input, times, outDir: join(outDir, 'frames'), signal });
            job.updateProgress('100%');
            return { files, outDir: join(outDir, 'frames') };
          });
        }
        const files = await extractFrames(cfg.ffmpeg, { input: args.input, times, outDir: join(outDir, 'frames'), signal: exec.signal });
        return { ok: true, action: 'extract', files, outDir: join(outDir, 'frames') };
      }
      if (args.action === 'board' || args.action === 'strip') {
        return background(ctx, exec, 'video', `frames.${args.action}`, async ({ job, signal }) => {
          let entries = Array.isArray(args.entries) ? args.entries : null;
          if (!entries) {
            if (!args.input) throw new Error(`${args.action} требует input или entries`);
            const times = parseTimes(args.times);
            const extracted = await extractFrames(cfg.ffmpeg, { input: args.input, times, outDir: join(outDir, `${args.action}-src`), signal });
            entries = extracted.map((f) => ({ path: f.path, timecode: timecode(f.time), scene: args.scene }));
          }
          const target = args.out ?? join(outDir, `${args.action}.png`);
          const board = await makeBoard(cfg.ffmpeg, { entries, out: target, cols: args.action === 'strip' ? entries.length : (args.cols ?? 4), fontFile, signal });
          job.updateProgress('100%');
          return { board, out: target };
        });
      }
      if (args.action === 'crops') {
        if (!args.input || !args.region) throw new Error('crops требует input и region');
        const target = args.out ?? join(outDir, 'crop.png');
        return { ok: true, action: 'crops', crop: await cropImage(cfg.ffmpeg, { input: args.input, out: target, region: args.region, signal: exec.signal }) };
      }
      if (args.action === 'diff') {
        if (!args.imageA || !args.imageB) throw new Error('diff требует imageA и imageB');
        const metrics = await compareImages(cfg.ffmpeg, { a: args.imageA, b: args.imageB, signal: exec.signal });
        return { ok: true, action: 'diff', metrics };
      }
      if (!args.input) throw new Error('safe-zone требует input');
      const target = args.out ?? join(outDir, 'safe-zone.png');
      const info = args.width && args.height ? { width: args.width, height: args.height } : await probeMedia(cfg.ffprobe, args.input);
      const zone = await safeZone(cfg.ffmpeg, { input: args.input, out: target, width: info.width, height: info.height, signal: exec.signal });
      return { ok: true, action: 'safe-zone', zone, source: info };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'catalog',
    description: 'Поиск и показ композиций из semantic-catalog.json (поиск по id, названию, смыслу).',
    parameters: {
      action: { type: 'string', required: true, enum: ['search', 'show'], description: 'search или show.' },
      query: { type: 'string', description: 'Поисковый запрос для search.' },
      id: { type: 'string', description: 'ID композиции для show.' },
      path: { type: 'string', description: 'Путь к semantic-catalog.json (по умолчанию из конфига).' },
      limit: { type: 'integer', description: 'Сколько результатов (до 50).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: textRender('catalog') },
    async execute(args) {
      const catalog = await loadCatalog(args.path ?? cfg.catalogPath);
      if (args.action === 'show') {
        if (!args.id) throw new Error('show требует id');
        const item = showCatalogItem(catalog.doc, args.id);
        if (!item) throw new Error(`композиция ${args.id} не найдена`);
        return { ok: true, action: 'show', catalog: catalog.path, item, total: catalog.count };
      }
      if (!args.query) throw new Error('search требует query');
      const result = searchCatalog(catalog.doc, args.query, { limit: Math.min(50, args.limit ?? 10) });
      return { ok: true, action: 'search', catalog: catalog.path, query: args.query, items: result.items, total: result.total };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'edl_audit',
    description: 'Аудит монтажа: стыки по словам, дубли фраз, приватность. Читает lecture.json и транскрипт Whisper.',
    parameters: {
      lecture: { type: 'string', required: true, description: 'Путь к lecture.json.' },
      transcript: { type: 'string', required: true, description: 'Путь к whisper-json.' },
      tolerance: { type: 'number', description: 'Допуск внутри слова, секунды (0.05).' },
      duration: { type: 'number', description: 'Длительность исходника, секунды.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: textRender('edl_audit') },
    async execute(args, exec) {
      const lecture = await loadJson(args.lecture);
      const transcript = await loadJson(args.transcript);
      const runAudit = (job, signal) => {
        if (signal?.aborted) throw new Error('отменено');
        const audit = auditEdl({ lecture, transcript, tolerance: args.tolerance ?? 0.05, duration: args.duration ?? null });
        job?.updateProgress('100%');
        return audit;
      };
      const words = (transcript.segments ?? []).reduce((n, s) => n + (s.words?.length ?? 0), 0);
      if (words > 2000) {
        return background(ctx, exec, 'video', `edl_audit ${args.lecture}`, ({ job, signal }) => runAudit(job, signal));
      }
      return { ok: true, action: 'edl_audit', ...runAudit(null, exec.signal) };
    },
  }));

  const stubOutput = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        action: { type: 'string', required: true },
        allowed: { type: 'boolean', required: true },
        reason: { type: 'string', required: true },
        required: { type: 'string' },
      },
    },
    render: (args, value) => [{ type: 'text', text: value.reason }],
  };

  ctx.tools.register(defineTool({
    name: 'render',
    description: 'Рендер Remotion: stills, video, pool, overlay. Production-гейт — явное разрешение; для теста DSH_VIDEO_ALLOW_RENDER=1. Рендерит только фикстуру, ничего не публикует.',
    parameters: {
      action: { type: 'string', required: true, enum: ['stills', 'video', 'pool', 'overlay'], description: 'Что рендерить.' },
      frames: { type: 'array', items: { type: 'integer' }, description: 'Кадры для stills/pool (по умолчанию 0,1 / 0,15,30,45,59).' },
      out: { type: 'string', description: 'Путь результата.' },
      outDir: { type: 'string', description: 'Каталог результатов.' },
      base: { type: 'string', description: 'Базовое видео для overlay.' },
      overlay: { type: 'string', description: 'Картинка/видео для overlay.' },
      x: { type: 'integer', description: 'Смещение overlay по X.' },
      y: { type: 'integer', description: 'Смещение overlay по Y.' },
      browserExecutable: { type: 'string', description: 'Запрещён: системный Chrome не используется.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => [{
        type: 'text',
        text: value.jobId ? value.message : value.reason ?? `render.${args.action}: ${value.ok ? 'ok' : 'failed'}`,
      }],
    },
    async execute(args, exec) {
      if (args.browserExecutable) {
        throw new Error('браузер задавать нельзя: используется только встроенный Chrome Headless Shell Remotion');
      }
      const permission = renderAllowed(exec.agent);
      if (!permission.allowed) {
        return { ok: false, allowed: false, action: `render.${args.action}`, reason: `render.${args.action}: ${permission.reason}`, required: 'явное разрешение пользователя или DSH_VIDEO_ALLOW_RENDER=1' };
      }
      const limits = { memoryMax: '2G', cpuQuota: '200%', runtimeMaxSec: 600 };
      return background(ctx, exec, 'video', `render.${args.action}`, async ({ job }) => {
        job.updateProgress('rendering');
        let value;
        if (args.action === 'stills') {
          const frames = args.frames?.length ? args.frames : [0, 1];
          const files = [];
          for (const frame of frames) {
            const result = await renderStill({ frame, out: args.out ? (frames.length === 1 ? args.out : undefined) : undefined, config: { cacheRoot: cfg.cacheRoot }, limits, env: process.env });
            for (const item of result.artifacts) files.push({ ...item, probe: (await probeArtifact(cfg.ffprobe, item.path)).probe });
          }
          value = { action: 'stills', files, chromeVersion: chromeVersion() };
        } else if (args.action === 'video') {
          const result = await renderVideo({ out: args.out, config: { cacheRoot: cfg.cacheRoot }, limits, env: process.env });
          value = { action: 'video', files: result.artifacts.map((a) => ({ ...a, duration: a.duration ?? 2 })), chromeVersion: chromeVersion(), cached: result.cached };
        } else if (args.action === 'pool') {
          const pool = await renderPool({ frames: args.frames?.length ? args.frames : [0, 15, 30, 45, 59], outDir: args.outDir ?? undefined, config: { cacheRoot: cfg.cacheRoot }, limits, env: process.env });
          value = { action: 'pool', files: pool.files, cached: pool.cached, chromeVersion: chromeVersion() };
        } else {
          const result = await overlayVideo({ base: args.base, overlay: args.overlay, out: args.out, x: args.x ?? 0, y: args.y ?? 0, config: { cacheRoot: cfg.cacheRoot } });
          value = { action: 'overlay', files: result.artifacts, cached: result.cached };
        }
        job.updateProgress('100%');
        return value;
      });
    },
  }));

  ctx.tools.register(defineTool(createMediaTool({
    cfg,
    startJob: ({ exec, kind, label, work }) => background(ctx, exec, kind, label, work),
  })));
}
