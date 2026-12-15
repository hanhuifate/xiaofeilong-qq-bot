


import { readIndex, contentTags, assetText, listItems, summary, tagsFromText,
  resolveAsset, samplesOf, SAMPLE_ROLE, isAnimated } from './asset-library.mjs';


export const ASSET_SCOPE = 'asset';
export const ASSET_KIND = 'asset';

const RRF_K = 60;


export function termsOf(text = '') {
  const raw = String(text || '').toLowerCase().trim();
  const words = raw.match(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu) || [];
  const out = [...new Set(words.flatMap(word => /^[\p{Script=Han}]+$/u.test(word) && word.length > 2
    ? Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))
    : [word]))];
  if (!out.length && raw.length >= 1 && raw.length <= 6) out.push(raw);
  return out.slice(0, 24);
}

function cosine(vector, row) {
  const dims = Number(row.dimensions) || 0;
  const buffer = row.vector;
  if (!dims || !buffer || dims !== vector.length || buffer.byteLength < dims * 4) return -1;
  const other = new Float32Array(buffer.buffer, buffer.byteOffset, dims);
  let sum = 0;
  for (let i = 0; i < dims; i++) sum += vector[i] * other[i];
  return sum;
}

export class AssetIndex {
  constructor({db = null, queue = null, embed = null, root = null, now = () => Date.now()} = {}) {
    this.db = db; this.queue = queue; this.embed = embed; this.root = root; this.now = now;
  }


  textOf(item) { return assetText(item, {root: this.root}); }


  sync({items = null} = {}) {
    const idx = readIndex(this.root);
    const rows = Array.isArray(items) ? items : idx.items;


    const indexable = rows.filter(x => x.role !== SAMPLE_ROLE);
    let queued = 0;
    for (const item of indexable) {
      const text = this.textOf(item);
      if (String(text || '').trim().length < 2) continue;
      try {
        if (this.queue?.enqueue({kind: ASSET_KIND, id: item.file, chat: ASSET_SCOPE, text})?.queued) queued++;
      } catch {                           }
    }
    let pruned = 0;
    if (this.db && rows.length) {
      try {
        const alive = new Set(indexable.map(x => String(x.file)));
        const existing = this.db.prepare(`SELECT subject_id FROM embedding_vectors WHERE kind=? AND chat=?`)
          .all(ASSET_KIND, ASSET_SCOPE);
        const del = this.db.prepare('DELETE FROM embedding_vectors WHERE kind=? AND chat=? AND subject_id=?');
        const delJob = this.db.prepare('DELETE FROM embedding_jobs WHERE kind=? AND chat=? AND subject_id=?');
        for (const row of existing) {
          if (alive.has(String(row.subject_id))) continue;
          del.run(ASSET_KIND, ASSET_SCOPE, row.subject_id);
          delJob.run(ASSET_KIND, ASSET_SCOPE, row.subject_id);
          pruned++;
        }
      } catch {                 }
    }
    return {queued, pruned, total: rows.length, indexed: indexable.length};
  }


  reindex({limit = 0} = {}) {
    const idx = readIndex(this.root);
    const items = Array.isArray(idx.items) ? idx.items : [];

    const usable = items.filter(x => x.role !== SAMPLE_ROLE);
    const rows = Number(limit) > 0 ? usable.slice(0, Number(limit)) : usable;
    let queued = 0;
    for (const item of rows) {
      const text = this.textOf(item);
      if (String(text || '').trim().length < 2) continue;
      try {
        if (this.queue?.enqueue({kind: ASSET_KIND, id: item.file, chat: ASSET_SCOPE, text})?.queued) queued++;
      } catch {                }
    }
    return queued;
  }


  nearest(vector, {limit = 30, minSimilarity = 0.35} = {}) {
    if (!this.db || !vector?.length) return [];
    let rows = [];
    try {
      rows = this.db.prepare(`SELECT subject_id,dimensions,vector FROM embedding_vectors
          WHERE kind=? AND chat=?`).all(ASSET_KIND, ASSET_SCOPE);
    } catch { return []; }
    const out = [];
    for (const row of rows) {
      const similarity = cosine(vector, row);
      if (similarity < minSimilarity) continue;
      out.push({file: row.subject_id, similarity});
    }
    return out.sort((a, b) => b.similarity - a.similarity).slice(0, Math.max(1, Math.min(200, limit)));
  }


  async search(query = '', {tags = [], source = null, limit = 12, vector = null, minSimilarity = 0.35} = {}) {
    const want = (Array.isArray(tags) ? tags : []).map(String).filter(Boolean);

    let pool = listItems({tags: want, source, root: this.root, limit: 1000});
    if (want.length && !pool.length) {
      return {ok: false, code: 'ASSET_NO_MATCH', items: [], tags: want,
        available: Object.keys(summary(this.root).byTag || {})};
    }

    if (!pool.length) pool = listItems({source, root: this.root, limit: 1000});
    if (!pool.length) return {ok: true, code: 'ASSET_EMPTY', items: []};

    const raw = String(query || '').trim().toLowerCase();
    const terms = termsOf(raw);
    const lexical = terms.length ? pool.map(item => {
      const hay = [item.file, ...contentTags(item), item.from, ...(item.marks || [])].join(' ').toLowerCase();
      const hits = terms.filter(term => hay.includes(term));
      if (!hits.length) return null;

      const tagHits = terms.filter(term => contentTags(item).join(' ').toLowerCase().includes(term));
      return {item, score: hits.length + tagHits.length * 2 + hits.reduce((s, t) => s + t.length, 0) / 10};
    }).filter(Boolean).sort((a, b) => b.score - a.score)
      .slice(0, 40).map(x => ({key: x.item.file, item: x.item})) : [];

    let semantic = [];
    if (raw.length >= 2) {
      let vec = Array.isArray(vector) ? vector : null;
      if (!vec && this.embed) {
        try { vec = await this.embed(raw); } catch { vec = null; }
      }
      if (vec?.length) {
        const byFile = new Map(pool.map(x => [x.file, x]));
        semantic = this.nearest(vec, {limit: 40, minSimilarity})
          .filter(hit => byFile.has(hit.file))
          .map(hit => ({key: hit.file, item: byFile.get(hit.file), similarity: hit.similarity}));
      }
    }

    const fused = new Map();
    lexical.forEach((row, i) => {
      const hit = fused.get(row.key) || {item: row.item, score: 0, match: [], similarity: null};
      hit.score += 1 / (RRF_K + i + 1); hit.match.push('wording'); fused.set(row.key, hit);
    });
    semantic.forEach((row, i) => {
      const hit = fused.get(row.key) || {item: row.item, score: 0, match: [], similarity: null};
      hit.score += 1 / (RRF_K + i + 1); hit.similarity = row.similarity;
      if (!hit.match.includes('meaning')) hit.match.push('meaning');
      fused.set(row.key, hit);
    });


    if (!fused.size) {
      if (raw) return {ok: false, code: 'ASSET_NO_MATCH', items: [], tags: want,
        available: Object.keys(summary(this.root).byTag || {})};
      return {ok: true, code: 'ASSET_LISTED', items: pool.slice(0, limit)};
    }
    const items = [...fused.values()]
      .sort((a, b) => b.score - a.score || (b.similarity ?? -1) - (a.similarity ?? -1))
      .slice(0, Math.max(1, Math.min(60, Number(limit) || 12)))


      .map(hit => {
        const resolved = resolveAsset(hit.item.file, this.root);
        const it = resolved.ok ? resolved.item : hit.item;
        return {...it, match: hit.match.join('+'), similarity: hit.similarity,
          ...(resolved.followed ? {followedFrom: hit.item.file} : {}),
          isAnimated: !!(it.animated || isAnimated(it.file)),
          samples: (samplesOf(it, this.root) || []).length};
      });
    return {ok: true, code: 'ASSET_SEARCHED', items};
  }

  stats() {
    let vectors = 0, pending = 0;
    if (this.db) {
      try { vectors = Number(this.db.prepare('SELECT COUNT(*) n FROM embedding_vectors WHERE kind=?').get(ASSET_KIND)?.n) || 0; } catch { vectors = 0; }
      try { pending = Number(this.db.prepare("SELECT COUNT(*) n FROM embedding_jobs WHERE kind=? AND status='pending'").get(ASSET_KIND)?.n) || 0; } catch { pending = 0; }
    }
    const sum = summary(this.root);
    return {total: sum.total, vectors, pending, untagged: sum.untagged, bySource: sum.bySource,
      byTag: sum.byTag, byMark: sum.byMark || {}};
  }
}


export function describeItems(items = [], {limit = 20} = {}) {
  return items.slice(0, limit).map(x => {
    const c = contentTags(x);


    const animated = x.animated || isAnimated(x.file);
    return `- ${x.file}${c.length ? `  [${c.join(',')}]` : '  [还没补内容标签]'}`
      + `${animated ? `  🎞动图${x.samples ? `(${x.samples}帧可看)` : ''}` : ''}`
      + `${(x.marks || []).length ? `  ★${x.marks.join('/')}` : ''}`
      + `${x.match ? `  (${x.match}${x.similarity ? ` ${x.similarity.toFixed(2)}` : ''})` : ''}`
      + `  ${String(x.from || '').slice(0, 40)}`;
  }).join('\n');
}

export { tagsFromText };