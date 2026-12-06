import { readdir, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runAllowFail } from './util.js';

/** Resolve the skill root: .agents first (DSH), then legacy .claude. */
export function resolveSkillRoot(config) {
  if (config.skillRoot) return config.skillRoot;
  const agents = join(config.brainRoot, '.agents', 'skills', 'work-video');
  const claude = join(config.brainRoot, '.claude', 'skills', 'work-video');
  return existsSync(join(agents, 'scripts', 'quality_gate.py')) ? agents : claude;
}

export function gatePath(config) {
  return config.qualityGate ?? join(resolveSkillRoot(config), 'scripts', 'quality_gate.py');
}

function parseJson(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

/** Run quality_gate.py; runtime failures throw with the exit code and the report path. */
export async function runGate(config, args, { reportPath = null, timeoutMs = 300000, signal } = {}) {
  const gate = gatePath(config);
  if (!existsSync(gate)) throw new Error(`quality_gate.py не найден по пути ${gate}`);
  const result = await runAllowFail(config.python ?? 'python3', [gate, ...args], { timeoutMs, signal });
  const stdoutJson = parseJson(result.stdout);
  const stderrJson = parseJson(result.stderr);
  if (result.code === 0) {
    if (stdoutJson === null) throw new Error(`quality_gate.py вернул код 0 без JSON (${gate})`);
    return { ok: true, code: result.code, json: stdoutJson, stderr: result.stderr };
  }
  if (stdoutJson && Array.isArray(stdoutJson.problems)) {
    return { ok: false, code: result.code, json: stdoutJson, stderr: result.stderr };
  }
  const detail = stderrJson?.error ?? result.stderr.trim().split('\n').slice(-2).join(' | ') ?? 'без сообщения';
  throw new Error(`quality_gate.py завершился с кодом ${result.code} (${reportPath ?? gate}): ${detail}`);
}

/** Unique report path under <project>/qa/quality; prepare must never overwrite. */
export async function uniqueReportPath(projectDir, phase = 'project') {
  const dir = join(projectDir, 'qa', 'quality');
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 23);
  for (let i = 0; i < 100; i += 1) {
    const candidate = join(dir, `${stamp}-${phase}${i ? `-${i}` : ''}.json`);
    if (!existsSync(candidate)) return candidate;
  }
  throw new Error('не удалось подобрать уникальное имя отчёта в ' + dir);
}

/** Newest quality-gate report for a project, or an explicit error. */
export async function latestReport(projectDir) {
  const dir = join(projectDir, 'qa', 'quality');
  let names = [];
  try { names = (await readdir(dir)).filter((n) => n.endsWith('.json')); } catch { names = []; }
  if (names.length === 0) throw new Error(`отчёт quality_gate не найден по пути ${dir}; сначала выполните qa prepare`);
  names.sort();
  return join(dir, names[names.length - 1]);
}

export function prepareArgs({ projectDir, courseDir, reportPath, phase = 'project', artifact = null, inputs = [] }) {
  const args = ['prepare', '--project', projectDir, '--report', reportPath, '--phase', phase];
  if (courseDir) args.push('--course', courseDir);
  if (artifact) args.push('--artifact', artifact);
  for (const input of inputs) args.push('--input', input);
  return args;
}

export async function prepareGate(config, options, exec) {
  const reportPath = options.reportPath ?? await uniqueReportPath(options.projectDir, options.phase);
  const result = await runGate(config, prepareArgs({ ...options, reportPath }), { reportPath, signal: exec?.signal });
  return { reportPath, ...result };
}

export function recordArgs({ reportPath, checkId, status, note, evidence = [] }) {
  const args = ['record', '--report', reportPath, '--id', checkId, '--status', status, '--note', note];
  for (const file of evidence) args.push('--evidence', file);
  return args;
}

export async function recordGate(config, options, exec) {
  const result = await runGate(config, recordArgs(options), { reportPath: options.reportPath, signal: exec?.signal });
  return { reportPath: options.reportPath, ...result };
}

export async function checkGate(config, { reportPath, allowOverlaps, signal }) {
  const args = ['check', '--report', reportPath];
  if (allowOverlaps) args.push('--allow-overlaps', allowOverlaps);
  return { reportPath, ...(await runGate(config, args, { reportPath, signal })) };
}
