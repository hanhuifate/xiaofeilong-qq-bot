import { createHash } from 'node:crypto';
import { SqliteVecIndex } from './vector-sqlitevec.mjs';
import { activationOf } from './memory-rerank.mjs';


const RRF_K = 60;
const hashOf = text => createHash('sha256').update(String(text)).digest('hex').slice(0, 32);
const STOP = new Set(['这个', '那个', '什么', '怎么', '可以', '一下', '之前', '上次', '记得']);


export function searchTerms(text) {
  const words = String(text || '').toLowerCase().match(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu) || [];
  const terms = words.flatMap(word => /^[\p{Script=Han}]+$/u.test(word) && word.length > 2
    ? Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2)) : [word]);
  return [...new Set(terms.filter(term => !STOP.has(term)))].slice(0, 24);
}

function tableExists(db, name) {
  try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name); }
  catch { return false; }
}
function cosine(vector, row) {
  const buffer = row.vector;
  const dims = Number(row.dimensions) || 0;
  if (!buffer || !dims || dims !== vector.length) return -1;
  if (buffer.byteLength < dims * 4) return -1;
  const other = new Float32Array(buffer.buffer, buffer.byteOffset, dims);
  let sum = 0;
  for (let i = 0; i < dims; i++) sum += vector[i] * other[i];
  return sum;
}

export class SemanticIndex {
  constructor({ db, cfg = {} } = {}) {
    this.db = db;
    const settings = cfg.memory?.search || {};


    this.settings = { maxScan: 60000, minSimilarity: 0.45, keywordLimit: 40, vectorLimit: 60, ...settings };


    this.vec = cfg.memory?.vector?.backend === 'sqlitevec' ? new SqliteVecIndex({ db, cfg }) : null;
  }
  get ready() { return !!this.db && tableExists(this.db, 'embedding_vectors'); }

  nearest(vector, { kind, chats = null, limit = 60, minSimilarity = this.settings.minSimilarity } = {}) {
    if (!this.ready || !vector?.length) return [];
    if (this.vec?.ready) return this.vec.nearest(vector, { kind, chats, limit, minSimilarity });
    const where = ['kind=?'], params = [String(kind)];
    if (Array.isArray(chats)) {
      if (!chats.length) return [];
      where.push(`chat IN (${chats.map(() => '?').join(',')})`);
      params.push(...chats.map(String));
    }
    let rows = [];
    try {
      rows = this.db.prepare(`SELECT chat,subject_id,dimensions,vector FROM embedding_vectors
          WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
        .all(...params, Math.max(1, Math.min(200000, Number(this.settings.maxScan) || 60000)));
    } catch { return []; }
    const scored = [];
    for (const row of rows) {
      const similarity = cosine(vector, row);
      if (similarity < minSimilarity) continue;
      scored.push({ chat: row.chat, id: row.subject_id, similarity });
    }
    return scored.sort((a, b) => b.similarity - a.similarity).slice(0, Math.max(1, Math.min(500, limit)));
  }
  fuse(lists, limit) {
    const merged = new Map();
    for (const [source, rows] of Object.entries(lists)) {
      rows.forEach((row, position) => {
        const key = row.key;
        const entry = merged.get(key) || { key, score: 0, sources: {}, similarity: null, row: null };
        entry.score += 1 / (RRF_K + position + 1);
        entry.sources[source] = (entry.sources[source] || 0) + 1;
        if (row.similarity !== undefined && row.similarity !== null) entry.similarity = row.similarity;
        if (!entry.row && row.row) entry.row = row.row;
        merged.set(key, entry);
      });
    }
    return [...merged.values()]
      .sort((a, b) => b.score - a.score || (b.similarity ?? -1) - (a.similarity ?? -1))
      .slice(0, Math.max(1, Math.min(50, limit)))
      .map(entry => ({ ...entry.row, match: Object.keys(entry.sources).sort().join('+'), similarity: entry.similarity,
        fusion: Number(entry.score.toFixed(5)) }));
  }

  memories(query, { chat, chats = null, limit = 10, vector = null, cutoff = 0, minSimilarity = this.settings.minSimilarity,

    allChats = false,

    includeWeak = false } = {}) {
    if (!this.db) return [];
    const crossChat = Array.isArray(chats);
    const scope = chats ? chats.map(String) : (chat === undefined || allChats ? null : [String(chat)]);
    const where = ['(expires=0 OR expires>?)', 'at>=?'], params = [Date.now(), Math.max(0, Number(cutoff) || 0)];
    where.push(includeWeak ? "status IN ('active','weak')" : "status='active'");


    if (crossChat) where.push("(visibility IS NULL OR visibility!='private')");
    if (scope) {
      if (!scope.length) return [];
      where.push(`chat IN (${scope.map(() => '?').join(',')})`); params.push(...scope);
    }
    let rows = [];
    try {
      rows = this.db.prepare(`SELECT id,chat,user,kind,text,importance,updated_at,sources,status,source_kind,confidence,u.activation,u.last_used
          FROM learned_memories LEFT JOIN memory_uses u ON u.memory_id=learned_memories.id
          WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 2000`).all(...params);
    } catch { return []; }
    const byId = new Map(rows.map(row => [row.id, row]));
    const terms = searchTerms(query);
    const lexical = terms.length ? rows.map(row => {
      const text = String(row.text).toLowerCase();
      const hits = terms.filter(term => text.includes(term));
      if (!hits.length) return null;
      const coverage = hits.length / terms.length;
      const weight = hits.reduce((sum, term) => sum + term.length, 0);
      return { row, score: coverage * 100 + weight };
    }).filter(Boolean).sort((a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at)
      .slice(0, this.settings.keywordLimit).map(x => ({ key: x.row.id, row: x.row })) : [];
    const semantic = vector ? this.nearest(vector, { kind: 'memory', chats: scope, limit: this.settings.vectorLimit, minSimilarity })
      .filter(x => byId.has(x.id))
      .map(x => ({ key: x.id, similarity: x.similarity, row: byId.get(x.id) })) : [];


    const fused = this.fuse({ keyword: lexical, vector: semantic }, 50)
      .sort((a,b)=>(b.fusion+0.01*activationOf(b))-(a.fusion+0.01*activationOf(a)))
      .slice(0,limit);


    if (fused.length || terms.length) return fused;
    return rows.sort((a, b) => b.importance - a.importance || b.updated_at - a.updated_at)
      .slice(0, limit).map(row => ({ ...row, match: '', similarity: null, fusion: 0 }));
  }

  events(query, { chat, chats = null, role = 'user', excludeIds = [], limit = 6, vector = null, cutoff = 0,
    minSimilarity = this.settings.minSimilarity } = {}) {
    if (!this.db) return [];
    const scope = chats ? chats.map(String) : (chat === undefined ? null : [String(chat)]);
    const where = ['at>=?'], params = [Math.max(0, Number(cutoff) || 0)];
    if (role) { where.push('role=?'); params.push(String(role)); }
    if (scope) {
      if (!scope.length) return [];
      where.push(`chat IN (${scope.map(() => '?').join(',')})`); params.push(...scope);
    }
    const excluded = [...new Set((excludeIds || []).map(String))];
    if (excluded.length) { where.push(`id NOT IN (${excluded.map(() => '?').join(',')})`); params.push(...excluded); }
    let rows = [];
    try {
      rows = this.db.prepare(`SELECT chat,id,at,user,role,text,json_extract(data,'$.speaker') AS speaker
          FROM chat_events WHERE ${where.join(' AND ')} ORDER BY at DESC LIMIT 3000`).all(...params);
    } catch { return []; }
    const byKey = new Map(rows.map(row => [`${row.chat}:${row.id}`, row]));
    const terms = searchTerms(query);
    const lexical = terms.length ? rows.map(row => {
      const text = String(row.text).toLowerCase();
      const hits = terms.filter(term => text.includes(term));
      if (!hits.length) return null;

      const weight = hits.reduce((sum, term) => sum + term.length, 0) + hits.length * 6;
      return { row, score: weight };
    }).filter(Boolean).sort((a, b) => b.score - a.score || b.row.at - a.row.at)
      .slice(0, this.settings.keywordLimit).map(x => ({ key: `${x.row.chat}:${x.row.id}`, row: x.row })) : [];
    const semantic = vector ? this.nearest(vector, { kind: 'event', chats: scope, limit: this.settings.vectorLimit, minSimilarity })
      .filter(x => byKey.has(`${x.chat}:${x.id}`))
      .map(x => ({ key: `${x.chat}:${x.id}`, similarity: x.similarity, row: byKey.get(`${x.chat}:${x.id}`) })) : [];
    return this.fuse({ keyword: lexical, vector: semantic }, limit);
  }

  coverage({ chats = null } = {}) {
    const empty = { memories: 0, memoriesTotal: 0, events: 0, eventsTotal: 0, vectors: 0, pending: 0, failed: 0 };
    if (!this.ready) return empty;
    try {
      const scope = Array.isArray(chats) && chats.length ? chats.map(String) : null;
      const clause = scope ? ` AND chat IN (${scope.map(() => '?').join(',')})` : '';
      const args = scope || [];
      const one = (sql, ...extra) => Number(this.db.prepare(sql).get(...extra)?.n) || 0;
      return {
        memories: one(`SELECT COUNT(*) n FROM embedding_vectors WHERE kind='memory'${clause}`, ...args),
        memoriesTotal: one('SELECT COUNT(*) n FROM learned_memories WHERE expires=0 OR expires>?', Date.now()),
        events: one(`SELECT COUNT(*) n FROM embedding_vectors WHERE kind='event'${clause}`, ...args),
        eventsTotal: one(`SELECT COUNT(*) n FROM chat_events WHERE role='user'${clause}`, ...args),
        vectors: one(`SELECT COUNT(*) n FROM embedding_vectors WHERE 1=1${clause}`, ...args),
        pending: one(`SELECT COUNT(*) n FROM embedding_jobs WHERE status='pending'${clause}`, ...args),
        failed: one(`SELECT COUNT(*) n FROM embedding_jobs WHERE status='failed'${clause}`, ...args)
      };
    } catch { return empty; }
  }
}

export { hashOf as contentHash };
