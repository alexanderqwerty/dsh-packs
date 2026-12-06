import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchCatalog, showCatalogItem } from '../lib/core/catalog.js';

const doc = {
  version: 1,
  items: [
    { id: 'ITEM-TITLE', name: 'Opening card', semantic_relation: 'topic', viewer_reads: 'Introduces a topic' },
    { id: 'ITEM-PROGRESS', name: 'Progress line', semantic_relation: 'progress', viewer_reads: 'Shows progress through stages' },
    { id: 'ITEM-PATH', name: 'Journey map', semantic_relation: 'route', viewer_reads: 'Shows a route with milestones' },
  ],
};

test('search finds a synthetic item by meaning', () => {
  const result = searchCatalog(doc, 'stages');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 'ITEM-PROGRESS');
});

test('search considers id and returns score', () => {
  const result = searchCatalog(doc, 'ITEM-PATH');
  assert.equal(result.items[0].id, 'ITEM-PATH');
  assert.ok(result.items[0].score > 0);
});

test('empty query and show', () => {
  assert.equal(searchCatalog(doc, '   ').items.length, 0);
  assert.equal(showCatalogItem(doc, 'item-title').name, 'Opening card');
  assert.equal(showCatalogItem(doc, 'NOPE'), null);
});
