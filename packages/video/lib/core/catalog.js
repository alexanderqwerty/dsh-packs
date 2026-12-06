import { readFile } from 'node:fs/promises';

export async function loadCatalog(catalogPath) {
  const doc = JSON.parse(await readFile(catalogPath, 'utf8'));
  return { path: catalogPath, doc, version: doc.version ?? doc.schema ?? null, count: (doc.items ?? []).length };
}

function haystack(item) {
  return [
    item.id, item.name, item.semantic_relation, item.viewer_reads, item.description,
    item.purpose, item.course_bound, ...(Array.isArray(item.tags) ? item.tags : []),
  ].filter(Boolean).join(' \n ').toLowerCase();
}

/** Rank catalog items by occurrence of the query terms in id/name/description. */
export function searchCatalog(doc, query, { limit = 10 } = {}) {
  const terms = String(query ?? '').toLowerCase().split(/[\s,.;:!?()]+/u).filter((t) => t.length > 1);
  if (terms.length === 0) return { items: [], total: (doc.items ?? []).length };
  const scored = [];
  for (const item of doc.items ?? []) {
    const text = haystack(item);
    const idName = `${item.id ?? ''} ${item.name ?? ''}`.toLowerCase();
    let score = 0;
    for (const term of terms) {
      const inText = text.includes(term);
      if (!inText) continue;
      score += 1 + Math.min(3, text.split(term).length - 1) + (idName.includes(term) ? 4 : 0);
      if (String(item.id ?? '').toLowerCase() === term) score += 10;
    }
    if (score > 0) scored.push({ score, item });
  }
  scored.sort((a, b) => b.score - a.score || String(a.item.id).localeCompare(String(b.item.id)));
  return {
    items: scored.slice(0, limit).map(({ score, item }) => ({ score, id: item.id, name: item.name ?? null, relation: item.semantic_relation ?? null, reads: item.viewer_reads ?? null })),
    total: scored.length,
  };
}

/** Find one catalog item by exact id (case-insensitive). */
export function showCatalogItem(doc, id) {
  const needle = String(id ?? '').toLowerCase();
  const item = (doc.items ?? []).find((i) => String(i.id ?? '').toLowerCase() === needle);
  return item ?? null;
}
