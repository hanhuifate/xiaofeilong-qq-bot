import { createHash } from 'node:crypto';


export const VECTOR_MIN_IMPORTANCE = 0.4;

export const VECTOR_KINDS = ['summary', 'knowledge'];

const hash = parts => createHash('sha256').update(parts.join('\0')).digest('hex');
const nowMs = () => Date.now();


export function activityDepth(row, cards = 0) {
  const kind = String(row?.kind || '');
  const detail = String(row?.detail || '');
  if (kind === 'share') return 'shared';
  if (kind === 'search') return 'search';
  if (kind === 'browse') return 'chosen';
  if (kind === 'skip') return 'skipped';


  if (kind === 'like') return 'liked';
  if (kind === 'unlike') return 'unliked';
  if (kind === 'coin') return 'coined';
  if (kind === 'favorite') return 'favorited';
  if (kind === 'unfavorite') return 'unfavorited';
  if (kind === 'comment') return 'commented';
  if (kind !== 'fetch') return kind || 'unknown';
  if (row?.ok === 0 || row?.ok === false) return 'failed';
  if (Number(cards) > 0) return 'cards';
  if (/subtitles/.test(detail)) return 'subtitles';
  if (/metadata/.test(detail) || !detail) return 'metadata';
  return 'fetched';
}

export class BiliStore {
  constructor(db, { queue = null, now = nowMs } = {}) {
    this.db = db;
    this.queue = queue;
    this.now = now;
  }

  #ftsOk() {
    try { this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='bili_cards_fts'").get(); return true; } catch { return false; }
  }


  #hasEmbedding() {
    try { return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='embedding_vectors'").get(); } catch { return false; }
  }


  static versionOf(video, pages = [], tags = []) {


    return hash([String(video.title || ''), String(video.description || ''),
      pages.map(p => `${p.page}:${p.cid}:${p.title || ''}`).join(','),
      tags.map(t => String(t)).sort().join(',')]).slice(0, 32);
  }

  static cardId(bvid, page, kind, text) {


    const tail = kind === 'summary' ? '' : String(text || '');
    return hash([String(bvid), String(page), String(kind), tail]).slice(0, 32);
  }


  upsertVideo(card, { pages = [], tags = [], sourceUrl = '', fetchedAt = this.now() } = {}) {
    const bvid = String(card?.bvid || '');
    if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) throw Error('BILI_INVALID_BVID');
    const version = BiliStore.versionOf(card, pages, tags);
    const existing = this.db.prepare('SELECT content_version,status FROM bili_videos WHERE bvid=?').get(bvid);
    const changed = !existing || existing.content_version !== version || existing.status === 'deleted';
    this.db.prepare(`INSERT INTO bili_videos(bvid,aid,title,owner,duration,pubdate,description,source_url,
        fetched_at,content_version,visibility,page_count,status,deleted_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,'external',?,'active',0)
      ON CONFLICT(bvid) DO UPDATE SET aid=excluded.aid,title=excluded.title,owner=excluded.owner,
        duration=excluded.duration,pubdate=excluded.pubdate,description=excluded.description,
        source_url=excluded.source_url,fetched_at=excluded.fetched_at,content_version=excluded.content_version,
        page_count=excluded.page_count,status='active',deleted_at=0`)
      .run(bvid, Number(card.aid) || 0, String(card.title || '').slice(0, 300), String(card.owner || '').slice(0, 120),
        Number(card.duration) || 0, Number(card.pubdate) || 0, String(card.description || '').slice(0, 4000),
        String(sourceUrl || `https://www.bilibili.com/video/${bvid}`), Number(fetchedAt) || this.now(),
        version, pages.length);
    for (const page of pages) {
      this.db.prepare(`INSERT INTO bili_pages(bvid,page,cid,title,duration,content_version)
        VALUES(?,?,?,?,?,?) ON CONFLICT(bvid,page) DO UPDATE SET cid=excluded.cid,title=excluded.title,
        duration=excluded.duration,content_version=excluded.content_version`)
        .run(bvid, Number(page.page) || 1, Number(page.cid) || 0, String(page.title || '').slice(0, 200),
          Number(page.duration) || 0, version);
    }
    return { bvid, version, changed };
  }


  upsertCards(bvid, cards, { version = '', page = 1 } = {}) {
    const out = { inserted: 0, updated: 0, skipped: 0, queued: 0 };
    for (const card of cards || []) {
      const text = String(card?.text || '').trim();
      const kind = String(card?.kind || 'summary');
      if (!text || !['summary', 'knowledge', 'tag', 'comment_digest', 'subtitle'].includes(kind)) continue;
      const at = this.now();
      const id = BiliStore.cardId(bvid, page, kind, text);
      const contentHash = hash([kind, text]).slice(0, 32);
      const before = this.db.prepare('SELECT content_hash,status FROM bili_cards WHERE id=?').get(id);
      if (before && before.content_hash === contentHash && before.status === 'active') { out.skipped++; continue; }
      this.db.prepare(`INSERT INTO bili_cards(id,bvid,page,kind,text,importance,confidence,content_hash,
          content_version,visible,created_at,updated_at,status)
        VALUES(?,?,?,?,?,?,?,?,?,1,?,?,'active')
        ON CONFLICT(id) DO UPDATE SET text=excluded.text,importance=excluded.importance,
          confidence=excluded.confidence,content_hash=excluded.content_hash,
          content_version=excluded.content_version,updated_at=excluded.updated_at,status='active'`)
        .run(id, bvid, Number(page) || 1, kind, text.slice(0, 4000),
          Number(card.importance) || 0, Number(card.confidence) || 0, contentHash, String(version || ''), at, at);
      before ? out.updated++ : out.inserted++;
      this.#ftsUpsert(id, bvid, text);
      if (this.#shouldVectorise(kind, card.importance)) {
        const result = this.queue?.enqueue({ kind: 'bili', id, chat: '', text }) || {};
        if (result.queued) out.queued++;
      }
    }
    return out;
  }

  #shouldVectorise(kind, importance) {
    if (!VECTOR_KINDS.includes(kind)) return false;


    const value = Number(importance) || 0;
    return value >= (value > 1 ? VECTOR_MIN_IMPORTANCE * 100 : VECTOR_MIN_IMPORTANCE);
  }

  upsertSegments(bvid, { cid, page = 1, segments = [], version = '' }) {
    if (!segments.length) return 0;
    this.db.prepare('DELETE FROM bili_segments WHERE bvid=? AND cid=?').run(bvid, Number(cid) || 0);
    const insert = this.db.prepare(`INSERT INTO bili_segments(id,bvid,cid,page,start_ms,end_ms,text,content_version,status)
      VALUES(?,?,?,?,?,?,?,?,'active')`);
    let n = 0;
    for (const seg of segments) {
      const text = String(seg.text || '').trim();
      if (!text) continue;
      insert.run(hash([bvid, String(cid), String(seg.startMs ?? seg.start_ms ?? 0), text]).slice(0, 32),
        bvid, Number(cid) || 0, Number(page) || 1, Number(seg.startMs ?? seg.start_ms ?? 0) || 0,
        Number(seg.endMs ?? seg.end_ms ?? 0) || 0, text.slice(0, 1000), String(version || ''));
      n++;
    }
    return n;
  }

  upsertCommentDigest(bvid, { page = 1, text, sampleCount = 0, version = '', fetchedAt = this.now() }) {
    const body = String(text || '').trim();
    if (!body) return null;
    const id = hash([bvid, String(page), 'comment_digest']).slice(0, 32);
    this.db.prepare(`INSERT INTO bili_comment_digests(id,bvid,page,text,sample_count,fetched_at,content_version,status)
      VALUES(?,?,?,?,?,?,?,'active')
      ON CONFLICT(id) DO UPDATE SET text=excluded.text,sample_count=excluded.sample_count,
        fetched_at=excluded.fetched_at,content_version=excluded.content_version,status='active'`)
      .run(id, bvid, Number(page) || 1, body.slice(0, 4000), Number(sampleCount) || 0, Number(fetchedAt) || this.now(), String(version || ''));
    return id;
  }

  #ftsUpsert(cardId, bvid, text) {
    if (!this.#ftsOk()) return;
    this.db.prepare('DELETE FROM bili_cards_fts WHERE card_id=?').run(cardId);
    this.db.prepare('INSERT INTO bili_cards_fts(text,card_id,bvid) VALUES(?,?,?)').run(expandForFts(text), cardId, bvid);
  }

  getVideo(bvid) {
    const row = this.db.prepare('SELECT * FROM bili_videos WHERE bvid=?').get(String(bvid));
    if (!row) return null;
    return { ...row, pages: this.db.prepare('SELECT * FROM bili_pages WHERE bvid=? ORDER BY page').all(String(bvid)) };
  }


  cards(bvid, { limit = 50 } = {}) {
    return this.db.prepare(`SELECT * FROM bili_cards WHERE bvid=? AND status='active'
      ORDER BY page, kind, updated_at DESC LIMIT ?`).all(String(bvid), Math.max(1, Math.min(500, limit)));
  }


  search(query, { limit = 10, bvid = '' } = {}) {
    const terms = ftsTerms(query);
    const size = Math.max(1, Math.min(50, limit));
    const scope = bvid ? ' AND c.bvid=?' : '';
    const scopeArgs = bvid ? [String(bvid)] : [];
    if (this.#ftsOk() && terms.length) {
      try {
        const rows = this.db.prepare(`SELECT c.*, v.title AS video_title, v.owner AS video_owner,
            bm25(bili_cards_fts) AS rank
          FROM bili_cards_fts f
          JOIN bili_cards c ON c.id=f.card_id
          JOIN bili_videos v ON v.bvid=c.bvid
          WHERE bili_cards_fts MATCH ? AND c.status='active' AND v.status='active'${scope}
          ORDER BY rank LIMIT ?`).all(terms.join(' OR '), ...scopeArgs, size);
        if (rows.length) return rows.map(row => ({ ...row, similarity: null, match: 'fts' }));
      } catch {                                               }
    }
    const like = '%' + String(query || '').trim() + '%';
    return this.db.prepare(`SELECT c.*, v.title AS video_title, v.owner AS video_owner
      FROM bili_cards c JOIN bili_videos v ON v.bvid=c.bvid
      WHERE c.text LIKE ? AND c.status='active' AND v.status='active'${scope}
      ORDER BY c.importance DESC, c.updated_at DESC LIMIT ?`).all(like, ...scopeArgs, size)
      .map(row => ({ ...row, similarity: null, match: 'like' }));
  }


  searchSemantic(vector, { limit = 10, keywordRows = [], index = null } = {}) {
    if (!index || !vector?.length) return keywordRows.slice(0, limit);
    const neighbours = index.nearest(vector, { kind: 'bili', limit: limit * 3, minSimilarity: 0.2 });
    if (!neighbours.length) return keywordRows.slice(0, limit);
    const fused = new Map();
    keywordRows.slice(0, limit * 2).forEach((row, position) => {
      fused.set(row.id, { row, score: 1 / (60 + position + 1) });
    });
    neighbours.forEach((hit, position) => {
      const entry = fused.get(hit.id) || { row: null, score: 0 };
      entry.score += 1 / (60 + position + 1);
      entry.similarity = hit.similarity;
      fused.set(hit.id, entry);
    });
    const missing = [...fused.entries()].filter(([, e]) => !e.row).map(([id]) => id);
    if (missing.length) {
      const rows = this.db.prepare(`SELECT c.*, v.title AS video_title, v.owner AS video_owner
        FROM bili_cards c JOIN bili_videos v ON v.bvid=c.bvid
        WHERE c.id IN (${missing.map(() => '?').join(',')}) AND c.status='active'`).all(...missing);
      for (const row of rows) fused.get(row.id).row = row;
    }
    return [...fused.values()].filter(e => e.row)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(e => ({ ...e.row, similarity: e.similarity ?? null, match: 'bili-vector+fts' }));
  }


  remove(bvid) {
    const id = String(bvid);
    this.db.prepare("UPDATE bili_videos SET status='deleted',deleted_at=? WHERE bvid=?").run(this.now(), id);
    this.db.prepare("UPDATE bili_cards SET status='deleted' WHERE bvid=?").run(id);
    this.db.prepare("UPDATE bili_segments SET status='deleted' WHERE bvid=?").run(id);
    this.db.prepare("UPDATE bili_comment_digests SET status='deleted' WHERE bvid=?").run(id);
    const cards = this.db.prepare('SELECT id FROM bili_cards WHERE bvid=?').all(id);
    for (const card of cards) {
      this.db.prepare('DELETE FROM bili_cards_fts WHERE card_id=?').run(card.id);
      if (this.#hasEmbedding()) {
        this.db.prepare("DELETE FROM embedding_vectors WHERE kind='bili' AND subject_id=?").run(card.id);
        this.db.prepare("DELETE FROM embedding_jobs WHERE kind='bili' AND subject_id=?").run(card.id);
      }
    }
    return cards.length;
  }


  purge(bvid) {
    const id = String(bvid);
    this.remove(id);
    const cards = this.db.prepare('SELECT id FROM bili_cards WHERE bvid=?').all(id);
    this.db.prepare('DELETE FROM bili_cards WHERE bvid=?').run(id);
    this.db.prepare('DELETE FROM bili_segments WHERE bvid=?').run(id);
    this.db.prepare('DELETE FROM bili_comment_digests WHERE bvid=?').run(id);
    this.db.prepare('DELETE FROM bili_pages WHERE bvid=?').run(id);
    this.db.prepare('DELETE FROM bili_videos WHERE bvid=?').run(id);
    for (const card of cards) {
      this.db.prepare('DELETE FROM bili_cards_fts WHERE card_id=?').run(card.id);
      if (this.#hasEmbedding()) this.db.prepare("DELETE FROM embedding_vectors WHERE kind='bili' AND subject_id=?").run(card.id);
    }
  }


  reindex() {
    if (!this.#ftsOk()) return { rebuilt: 0, reason: 'FTS_UNAVAILABLE' };
    this.db.exec('DELETE FROM bili_cards_fts');
    const rows = this.db.prepare("SELECT id,bvid,text FROM bili_cards WHERE status='active'").all();
    const insert = this.db.prepare('INSERT INTO bili_cards_fts(text,card_id,bvid) VALUES(?,?,?)');
    for (const row of rows) insert.run(expandForFts(row.text), row.id, row.bvid);
    return { rebuilt: rows.length };
  }


  enqueueMissing(limit = 200) {
    if (!this.queue || !this.#hasEmbedding()) return 0;
    const rows = this.db.prepare(`SELECT c.id,c.text,c.kind,c.importance FROM bili_cards c
      LEFT JOIN embedding_vectors v ON v.kind='bili' AND v.subject_id=c.id AND v.segment=0
      WHERE c.status='active' AND v.subject_id IS NULL
        AND c.kind IN (${VECTOR_KINDS.map(() => '?').join(',')}) AND c.importance>=?
      ORDER BY c.updated_at DESC LIMIT ?`)
      .all(...VECTOR_KINDS, VECTOR_MIN_IMPORTANCE, Math.max(1, Math.min(2000, limit)));
    let queued = 0;
    for (const row of rows) if (this.queue.enqueue({ kind: 'bili', id: row.id, chat: '', text: row.text }).queued) queued++;
    return queued;
  }


  stats() {
    const one = (sql, ...args) => Number(this.db.prepare(sql).get(...args)?.n) || 0;
    const indexed = this.#hasEmbedding();
    return {
      videos: one("SELECT COUNT(*) n FROM bili_videos WHERE status='active'"),
      deletedVideos: one("SELECT COUNT(*) n FROM bili_videos WHERE status='deleted'"),
      cards: one("SELECT COUNT(*) n FROM bili_cards WHERE status='active'"),
      segments: one("SELECT COUNT(*) n FROM bili_segments WHERE status='active'"),
      digests: one("SELECT COUNT(*) n FROM bili_comment_digests WHERE status='active'"),
      vectors: indexed ? one("SELECT COUNT(*) n FROM embedding_vectors WHERE kind='bili'") : 0,
      pendingVectors: indexed ? one("SELECT COUNT(*) n FROM embedding_jobs WHERE kind='bili' AND status='pending'") : 0,
      failedVectors: indexed ? one("SELECT COUNT(*) n FROM embedding_jobs WHERE kind='bili' AND status='failed'") : 0,
      eligibleNotIndexed: indexed ? one(`SELECT COUNT(*) n FROM bili_cards c
        LEFT JOIN embedding_vectors v ON v.kind='bili' AND v.subject_id=c.id AND v.segment=0
        WHERE c.status='active' AND v.subject_id IS NULL AND c.kind IN (${VECTOR_KINDS.map(() => '?').join(',')})
          AND c.importance>=?`, ...VECTOR_KINDS, VECTOR_MIN_IMPORTANCE) : 0,
      lastFetchedAt: one('SELECT MAX(fetched_at) n FROM bili_videos'),
      pendingShares: one("SELECT COUNT(*) n FROM bili_shares WHERE status='pending'"),
      lastActivityAt: one('SELECT MAX(at) n FROM bili_activity'),
      activityToday: one('SELECT COUNT(*) n FROM bili_activity WHERE at>=?', this.now() - 86400000)
    };
  }


  logActivity({ kind, chat = '', source = '', query = '', bvid = '', title = '', ok = true, resultCount = 0, detail = '' } = {}) {
    const id = hash([String(kind), String(this.now()), String(bvid), String(query), Math.random()]).slice(0, 32);
    this.db.prepare(`INSERT INTO bili_activity(id,at,kind,chat,source,query,bvid,title,ok,result_count,detail)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, this.now(), String(kind || 'search').slice(0, 20), String(chat || ''), String(source || '').slice(0, 20),
        String(query || '').slice(0, 200), String(bvid || ''), String(title || '').slice(0, 200),
        ok ? 1 : 0, Number(resultCount) || 0, String(detail || '').slice(0, 300));
    return id;
  }

  activity({ limit = 30, kind = '' } = {}) {
    const size = Math.max(1, Math.min(200, Number(limit) || 30));
    const rows = kind
      ? this.db.prepare('SELECT * FROM bili_activity WHERE kind=? ORDER BY at DESC LIMIT ?').all(String(kind), size)
      : this.db.prepare('SELECT * FROM bili_activity ORDER BY at DESC LIMIT ?').all(size);
    return rows.map(row => ({ ...row, ok: row.ok === 1 }));
  }


  history({ since = 0, kind = '', bvid = '', query = '', ok = null, limit = 20, offset = 0 } = {}) {
    const size = Math.max(1, Math.min(50, Number(limit) || 20));
    const skip = Math.max(0, Math.min(5000, Number(offset) || 0));
    const where = ['at>=?'];
    const args = [Number(since) || 0];
    if (kind) { where.push('kind=?'); args.push(String(kind)); }
    if (bvid) { where.push('bvid=?'); args.push(String(bvid)); }
    if (query) { where.push('(query LIKE ? OR title LIKE ?)'); args.push(`%${query}%`, `%${query}%`); }
    if (ok !== null && ok !== undefined) { where.push('ok=?'); args.push(ok ? 1 : 0); }
    const clause = where.join(' AND ');
    const rows = this.db.prepare(`SELECT * FROM bili_activity WHERE ${clause} ORDER BY at DESC LIMIT ? OFFSET ?`)
      .all(...args, size, skip);
    const total = Number(this.db.prepare(`SELECT COUNT(*) n FROM bili_activity WHERE ${clause}`).get(...args)?.n) || 0;
    return { total, hasMore: skip + rows.length < total, rows: rows.map(row => this.#activityView(row)) };
  }


  #activityView(row) {
    const bvid = String(row.bvid || '');
    const video = bvid
      ? this.db.prepare('SELECT title,status,fetched_at FROM bili_videos WHERE bvid=?').get(bvid) : null;
    const cards = bvid
      ? Number(this.db.prepare("SELECT COUNT(*) n FROM bili_cards WHERE bvid=? AND status='active'").get(bvid)?.n) || 0
      : 0;
    const share = bvid
      ? this.db.prepare('SELECT status FROM bili_shares WHERE bvid=? ORDER BY at DESC LIMIT 1').get(bvid) : null;
    const detail = String(row.detail || '');
    const signals = [];
    if (/tags/.test(detail)) signals.push('标签');
    if (/subtitles/.test(detail)) signals.push('字幕');
    if (/comments/.test(detail)) signals.push('评论摘要');
    if (cards) signals.push(`知识卡 ${cards} 张`);
    if (share?.status) signals.push('分享 ' + share.status);


    const depth = share?.status === 'sent' ? 'sent' : activityDepth(row, row.result_count);
    return {
      at: Number(row.at) || 0,
      kind: String(row.kind || ''),
      ok: row.ok === 1,
      bvid,
      title: String(video?.title || row.title || ''),
      query: String(row.query || ''),
      detail,
      depth,
      signals,

      videoStatus: String(video?.status || (bvid ? 'gone' : '')),
      shareStatus: String(share?.status || '')
    };
  }


  countActivity({ kind = '', since = 0 } = {}) {
    const row = this.db.prepare('SELECT COUNT(*) n FROM bili_activity WHERE at>=? AND (?=\'\' OR kind=?)')
      .get(Number(since) || 0, String(kind || ''), String(kind || ''));
    return Number(row?.n) || 0;
  }


  queueShare({ bvid, page = 1, cardId = '', title = '', reason = '' } = {}) {
    const id0 = String(bvid || '');
    if (!/^BV[0-9A-Za-z]{10}$/.test(id0)) throw Error('BILI_INVALID_BVID');
    const existing = this.db.prepare("SELECT id FROM bili_shares WHERE bvid=? AND page=? AND status='pending'")
      .get(id0, Number(page) || 1);
    if (existing) return { queued: false, id: existing.id };
    const id = hash([id0, String(page), String(this.now()), String(Math.random())]).slice(0, 32);
    this.db.prepare(`INSERT INTO bili_shares(id,at,bvid,page,card_id,title,reason,status,decided_at,note)
      VALUES(?,?,?,?,?,?,?,'pending',0,'')`)
      .run(id, this.now(), id0, Number(page) || 1, String(cardId || ''), String(title || '').slice(0, 200),
        String(reason || '').slice(0, 200));
    return { queued: true, id };
  }

  shares({ status = 'pending', limit = 20 } = {}) {
    const rows = status
      ? this.db.prepare('SELECT * FROM bili_shares WHERE status=? ORDER BY at DESC LIMIT ?')
        .all(String(status), Math.max(1, Math.min(100, Number(limit) || 20)))
      : this.db.prepare('SELECT * FROM bili_shares ORDER BY at DESC LIMIT ?').all(Math.max(1, Math.min(100, Number(limit) || 20)));
    return rows.map(row => ({
      ...row,
      video: this.db.prepare('SELECT title,owner FROM bili_videos WHERE bvid=?').get(row.bvid) || null
    }));
  }


  decideShare(id, status, note = '') {
    if (!['approved', 'dismissed', 'sent'].includes(status)) throw Error('BILI_SHARE_STATUS_INVALID');
    const row = this.db.prepare('SELECT id FROM bili_shares WHERE id=?').get(String(id));
    if (!row) throw Error('BILI_SHARE_NOT_FOUND');
    this.db.prepare('UPDATE bili_shares SET status=?,decided_at=?,note=? WHERE id=?')
      .run(status, this.now(), String(note || '').slice(0, 200), String(id));
    return { id: String(id), status };
  }
}

                                                                                 export function ftsTerms(query) {
  const words = String(query || '').toLowerCase().match(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu) || [];
  const terms = [...new Set(words.flatMap(w => /^[\p{Script=Han}]+$/u.test(w) && w.length > 2
    ? Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2))
    : [w]))].slice(0, 16);
  return terms.map(t => '"' + t.replace(/"/g, '""') + '"');
}


export function expandForFts(text) {
  const source = String(text || '');
  const out = [source];
  for (const run of source.match(/[\p{Script=Han}]+/gu) || []) {
    if (run.length < 2) continue;
    for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
  }
  return out.join(' ');
}
