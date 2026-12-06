import { readFile } from 'node:fs/promises';
import { timecode } from './util.js';

const PRIVACY = [
  { kind: 'phone', re: /(?:\+7|8)[\s(-]?\d{3}[\s)-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}/u, message: 'похоже на телефон' },
  { kind: 'email', re: /[\w.+-]+@[\w-]+\.[\w.-]{2,}/u, message: 'похоже на e-mail' },
  { kind: 'passport', re: /\b(?:паспорт|снилс|инн)\b/iu, message: 'упоминание документа' },
  { kind: 'address', re: /\b(?:ул\.|улица|проспект|переулок|д\.\s*\d+)\b/iu, message: 'похоже на адрес' },
];

function normalizeWord(word) {
  return String(word ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Flatten transcript segments into words with absolute times. */
export function flattenWords(transcript) {
  const words = [];
  for (const segment of transcript.segments ?? []) {
    if (Array.isArray(segment.words) && segment.words.length) {
      for (const w of segment.words) {
        if (Number.isFinite(w.start) && Number.isFinite(w.end)) {
          words.push({ word: w.word, norm: normalizeWord(w.word), start: w.start, end: w.end });
        }
      }
    } else if (Number.isFinite(segment.start) && Number.isFinite(segment.end)) {
      for (const word of String(segment.text ?? '').split(/\s+/).filter(Boolean)) {
        words.push({ word, norm: normalizeWord(word), start: segment.start, end: segment.end });
      }
    }
  }
  words.sort((a, b) => a.start - b.start);
  return words;
}

function cutIssue(t, words, tolerance) {
  const word = words.find((w) => w.start < t && t < w.end);
  if (word) {
    const inside = Math.min(t - word.start, word.end - t);
    return { kind: 'cut-inside-word', severity: inside > tolerance ? 'error' : 'warning', at: t, message: `рез на ${t.toFixed(3)} с внутри слова «${word.word}» (${(inside * 1000).toFixed(0)} мс от края)` };
  }
  const before = [...words].reverse().find((w) => w.end <= t);
  const after = words.find((w) => w.start >= t);
  if (before && after) {
    const gap = after.start - before.end;
    if (gap > 1.5) {
      return { kind: 'cut-in-silence', severity: 'warning', at: t, message: `рез на ${t.toFixed(3)} с в паузе ${gap.toFixed(2)} с` };
    }
  }
  return null;
}

/** Find repeated word n-grams (default 6) at least `minGap` seconds apart. */
export function findDuplicates(words, { n = 6, minGap = 1.5, limit = 8 } = {}) {
  const seen = new Map();
  const issues = [];
  for (let i = 0; i + n <= words.length; i += 1) {
    const gram = words.slice(i, i + n).map((w) => w.norm).join(' ');
    if (gram.replace(/\s/g, '').length < 12) continue;
    const prev = seen.get(gram);
    if (prev === undefined) {
      seen.set(gram, i);
      continue;
    }
    const gap = words[i].start - words[prev + n - 1].end;
    if (gap >= minGap) {
      issues.push({
        kind: 'duplicate', severity: 'warning', at: words[i].start,
        message: `повтор фразы: «${words.slice(i, i + n).map((w) => w.word).join(' ')}» (первый раз ${timecode(words[prev].start)})`,
      });
      if (issues.length >= limit) return issues;
    }
  }
  return issues;
}

/** Audit cuts vs words, duplicates and private data. Read-only. */
export function auditEdl({ lecture, transcript, tolerance = 0.05, duration = null }) {
  const words = flattenWords(transcript);
  const removes = Array.isArray(lecture?.remove) ? lecture.remove : [];
  const issues = [];

  for (const [i, r] of removes.entries()) {
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end)) {
      issues.push({ kind: 'bad-range', severity: 'error', at: r.start ?? null, message: `вырез #${i + 1}: нужны числовые start/end` });
      continue;
    }
    if (r.end <= r.start) issues.push({ kind: 'bad-range', severity: 'error', at: r.start, message: `вырез #${i + 1}: end <= start` });
    if (duration && (r.start < 0 || r.end > duration + 0.01)) {
      issues.push({ kind: 'range-outside', severity: 'warning', at: r.start, message: `вырез #${i + 1} выходит за длительность ${duration.toFixed(2)} с` });
    }
    for (const t of [r.start, r.end]) {
      const issue = cutIssue(t, words, tolerance);
      if (issue) issues.push({ ...issue, message: `вырез #${i + 1}: ${issue.message}` });
    }
  }

  for (let i = 1; i < removes.length; i += 1) {
    if (Number.isFinite(removes[i].start) && Number.isFinite(removes[i - 1].end) && removes[i].start < removes[i - 1].end) {
      issues.push({ kind: 'overlap', severity: 'error', at: removes[i].start, message: `вырезы #${i} и #${i + 1} пересекаются` });
    }
  }

  issues.push(...findDuplicates(words));

  for (const segment of transcript?.segments ?? []) {
    const text = String(segment.text ?? '');
    for (const rule of PRIVACY) {
      if (rule.re.test(text)) {
        issues.push({ kind: `privacy-${rule.kind}`, severity: 'warning', at: segment.start ?? null, message: `${rule.message}: «${text.slice(0, 120)}»` });
      }
    }
  }

  const bySeverity = { error: 0, warning: 0, info: 0 };
  for (const issue of issues) bySeverity[issue.severity] += 1;
  return {
    issues: issues.map((issue) => ({ ...issue, timecode: Number.isFinite(issue.at) ? timecode(issue.at) : null })),
    stats: { segments: (transcript?.segments ?? []).length, words: words.length, removes: removes.length, duplicates: issues.filter((i) => i.kind === 'duplicate').length, bySeverity },
  };
}

export async function loadJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}
