import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditEdl, flattenWords, findDuplicates } from '../lib/core/edl.js';

const transcript = {
  segments: [
    {
      start: 0, end: 4,
      text: 'Привет мир это тест почты test@example.com',
      words: [
        { word: 'Привет', start: 0, end: 0.5 },
        { word: 'мир', start: 0.5, end: 1.0 },
        { word: 'это', start: 1.2, end: 1.5 },
        { word: 'тест', start: 1.5, end: 2.0 },
        { word: 'почты', start: 2.0, end: 2.6 },
        { word: 'test@example.com', start: 2.6, end: 3.4 },
      ],
    },
    {
      start: 10, end: 14,
      text: 'Привет мир это тест почты снова',
      words: [
        { word: 'Привет', start: 10, end: 10.5 },
        { word: 'мир', start: 10.5, end: 11.0 },
        { word: 'это', start: 11.2, end: 11.5 },
        { word: 'тест', start: 11.5, end: 12.0 },
        { word: 'почты', start: 12.0, end: 12.6 },
        { word: 'снова', start: 12.6, end: 13.2 },
      ],
    },
  ],
};

test('flattenWords собирает слова по времени', () => {
  const words = flattenWords(transcript);
  assert.equal(words.length, 12);
  assert.deepEqual(words.map((w) => w.norm).slice(0, 3), ['привет', 'мир', 'это']);
});

test('рез внутри слова — error, на границе — нет', () => {
  const inside = auditEdl({ lecture: { remove: [{ start: 0.25, end: 0.5 }] }, transcript });
  assert.ok(inside.issues.some((i) => i.kind === 'cut-inside-word' && i.severity === 'error'));
  const boundary = auditEdl({ lecture: { remove: [{ start: 0.5, end: 1.2 }] }, transcript });
  assert.equal(boundary.issues.filter((i) => i.kind === 'cut-inside-word').length, 0);
});

test('дубли фраз находятся', () => {
  const dupes = findDuplicates(flattenWords(transcript), { n: 5, minGap: 1 });
  assert.equal(dupes.length, 1);
  assert.equal(dupes[0].kind, 'duplicate');
});

test('приватность и пересечение вырезов', () => {
  const result = auditEdl({
    lecture: { remove: [{ start: 0.25, end: 1.0 }, { start: 0.8, end: 1.4 }] },
    transcript,
    duration: 20,
  });
  assert.ok(result.issues.some((i) => i.kind === 'privacy-email'));
  assert.ok(result.issues.some((i) => i.kind === 'overlap'));
  assert.ok(result.stats.bySeverity.error >= 2);
});

test('чистый случай без ошибок', () => {
  const clean = {
    segments: [{
      start: 0, end: 2,
      words: [
        { word: 'раз', start: 0, end: 0.4 }, { word: 'два', start: 0.5, end: 0.9 },
        { word: 'три', start: 1.0, end: 1.4 }, { word: 'четыре', start: 1.5, end: 2.0 },
      ],
    }],
  };
  const result = auditEdl({ lecture: { remove: [{ start: 0.4, end: 0.5 }] }, transcript: clean, duration: 3 });
  assert.equal(result.issues.filter((i) => i.severity === 'error').length, 0);
});
