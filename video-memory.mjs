


import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(String(value)).digest('hex');
const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const clip = (value, size) => clean(value).slice(0, size);

export const NOTE_KINDS = ['knowledge', 'reflection', 'interest', 'question'];
export const NOTE_KIND_LABEL = {
  knowledge: '视频知识',
  reflection: '她自己的看法',
  interest: '兴趣变化',
  question: '还没弄明白'
};
export const SESSION_STATUS_LABEL = {
  ok: '读取完成',
  partial: '部分读取',
  skipped: '内容没变，跳过',
  failed: '读取失败'
};


export function readDepth(read = {}) {
  const parts = [];
  if (read.metadata) parts.push(read.descChars ? `标题与简介（简介 ${read.descChars} 字）` : '标题与简介');
  if (read.tags) parts.push(read.tagCount ? `标签 ${read.tagCount} 个` : '标签');
  if (read.subtitles) {
    if (read.legacy) parts.push('字幕（旧记录）');
    else {
      const used = Number(read.subtitleUsedChars) || 0;
      const got = Number(read.subtitleChars) || 0;

      if (used && got && used < got) parts.push(`字幕取回 ${got} 字（进入模型 ${used} 字）`);
      else if (used) parts.push(`字幕 ${used} 字`);
      else parts.push(`字幕 ${got} 字`);
    }
  }
  if (read.comments || read.commentsRead) {
    if (read.legacy) parts.push('评论样本（旧记录）');
    else {
      const used = Number(read.commentsUsed) || 0;
      const got = Number(read.comments) || 0;
      parts.push(used && used < got ? `评论取回 ${got} 条（${used} 条摘要进入模型）` : `评论样本 ${got} 条`);
    }
  }
  if (read.frames) parts.push(`画面 ${Number(read.frames)} 帧`);
  if (read.audio) {
    const segs = Array.isArray(read.audioSegments) ? read.audioSegments : [];
    const total = segs.reduce((sum, s) => sum + (Number(s.seconds) || 0), 0);
    const span = total >= 1 ? `音频 ${Math.round(total)} 秒` : '音频片段';


    const byModel = segs.some(s2 => s2?.heard?.by === 'audio-model');
    if (byModel) parts.push(`${span}（${segs.find(s2 => s2?.heard?.by === 'audio-model')?.heard?.model || '音频模型'} 听过）`);
    else if (read.audioHeard) parts.push(`${span}（交给模型听过）`);
    else if (read.audioTranscript) parts.push(`${span}（只做了语音转写）`);
    else parts.push(span);
  }
  return parts;
}


export function readCaveats(read = {}) {
  const out = [];
  if (read.legacy) out.push('这是旧记录，当时没保存读取字数与截断情况');
  if (read.subtitles && read.subtitleTruncated) {
    out.push(`字幕只用了 ${Number(read.subtitleUsedChars) || 0} / ${Number(read.subtitleChars) || 0} 字`);
  }
  if (read.commentsTruncated) {
    out.push(`评论只把 ${Number(read.commentsUsed) || 0} / ${Number(read.comments) || 0} 条交给模型`);
  }
  if (!read.frames) out.push('没有看过画面');
  if (!read.audio) out.push('没有取过音频，没听过声音、配乐和音效');
  else {

    const segs = Array.isArray(read.audioSegments) ? read.audioSegments : [];

    const total = segs.reduce((sum, s) => sum + (Number(s.seconds) || 0), 0);
    const understood = segs.filter(s => s.heard && s.heard.by === 'audio-model' && !s.heard.unsure)
      .reduce((sum, s) => sum + (Number(s.heard.heardSeconds) || Number(s.seconds) || 0), 0);
    const shaky = segs.filter(s => s.heard && s.heard.by === 'audio-model' && s.heard.unsure);
    if (total && understood < total) {
      out.push(understood > 0
        ? `只对约 ${Math.round(understood)} / ${Math.round(total)} 秒有可靠的听感，其余没听或没听清，不能推成整段结论`
        : `取到了约 ${Math.round(total)} 秒音频，但声音理解没给出可靠结论（不能算听过），也不能推成整段结论`);
    } else if (total) {
      out.push(`只听了约 ${Math.round(total)} 秒的片段，其余时间没听，不能推成整段结论`);
    }
    if (shaky.length) out.push(`${shaky.length} 段音频模型自己说没把握`);

    const heardThisTime = read.audioHeardLast !== undefined ? !!read.audioHeardLast : !!read.audioHeard;
    if (!heardThisTime) out.push('最近这一次只有语音转写，配乐、音效、语气这些非语言声音没有给出可靠判断');
    if (read.audioUncertain) out.push(`音频里有没听清的部分：${read.audioUncertain}`);
  }
  return out;
}

export function depthLabel(read = {}) {
  const parts = readDepth(read);
  if (!parts.length) return '没有读到内容';
  if (!read.subtitles && !read.comments && !read.frames && !read.audio) {
    return read.tags ? '只看了标题、简介和标签' : '只看了标题与简介';
  }
  return '读了' + parts.join('、');
}

export class VideoMemory {
  constructor({ db, now = () => Date.now() } = {}) {
    this.db = db;
    this.now = now;
    this.ready = false;
  }

  ensure() {
    if (this.ready || !this.db) return this;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS video_sessions(
        id TEXT PRIMARY KEY,
        bvid TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        batch TEXT NOT NULL DEFAULT '',
        watched_at INTEGER NOT NULL,
        read_json TEXT NOT NULL DEFAULT '{}',
        depth TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ok',
        cards_new INTEGER NOT NULL DEFAULT 0,
        cards_updated INTEGER NOT NULL DEFAULT 0,
        detail TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      -- 带时间戳的字幕行：她答"第2句是什么""第40秒那句"要靠它，
      -- 以前只把字幕切成知识卡，时间戳和句子顺序都丢了。
      CREATE TABLE IF NOT EXISTS video_subtitle_lines(
        bvid TEXT NOT NULL,
        page INTEGER NOT NULL DEFAULT 1,
        idx INTEGER NOT NULL,
        start_ms INTEGER NOT NULL DEFAULT 0,
        end_ms INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL DEFAULT '',
        lang TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY(bvid,page,idx)
      );
      CREATE INDEX IF NOT EXISTS video_sessions_bvid ON video_sessions(bvid,watched_at DESC);
      CREATE INDEX IF NOT EXISTS video_sessions_time ON video_sessions(watched_at DESC);
      CREATE TABLE IF NOT EXISTS video_session_cards(
        session_id TEXT NOT NULL,
        card_id TEXT NOT NULL,
        bvid TEXT NOT NULL,
        change TEXT NOT NULL DEFAULT 'new',
        PRIMARY KEY(session_id,card_id)
      );
      CREATE TABLE IF NOT EXISTS video_notes(
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL DEFAULT '',
        bvid TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'model',
        card_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS video_notes_bvid ON video_notes(bvid,created_at DESC);
      CREATE INDEX IF NOT EXISTS video_notes_kind ON video_notes(kind,created_at DESC);
      CREATE TABLE IF NOT EXISTS video_note_reuse(
        session_id TEXT NOT NULL,
        note_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY(session_id,note_id)
      );
      CREATE TABLE IF NOT EXISTS video_note_history(
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        at INTEGER NOT NULL,
        reason TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS video_assets(
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL DEFAULT '',
        bvid TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'frame',
        path TEXT NOT NULL,
        at_ms INTEGER NOT NULL DEFAULT 0,
        batch TEXT NOT NULL DEFAULT '',
        origin_url TEXT NOT NULL DEFAULT '',
        license TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS video_assets_bvid ON video_assets(bvid,created_at DESC);
      CREATE TABLE IF NOT EXISTS video_actions(
        id TEXT PRIMARY KEY,
        bvid TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'ok',
        reason TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        chat TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS video_actions_bvid ON video_actions(bvid,at DESC);
      CREATE INDEX IF NOT EXISTS video_actions_time ON video_actions(at DESC);
    `);

    try { this.db.exec('ALTER TABLE video_notes ADD COLUMN scope_json TEXT NOT NULL DEFAULT \'\''); } catch {          }
    this.ready = true;
    return this;
  }


  recordSession({ bvid, title = '', owner = '', url = '', source = '', batch = '',
    watchedAt = this.now(), read = {}, cards = {}, status = 'ok', detail = '' } = {}) {
    this.ensure();
    if (!/^BV[0-9A-Za-z]{10}$/.test(String(bvid || ''))) throw Error('BILI_BVID_INVALID');
    const at = Number(watchedAt) || this.now();
    const id = hash([bvid, batch, at, status]).slice(0, 24);
    const payload = {
      metadata: read.metadata !== false,
      descChars: Math.max(0, Number(read.descChars) || 0),
      tags: !!read.tags,
      tagCount: Math.max(0, Number(read.tagCount) || 0),
      subtitles: !!read.subtitles,

      subtitleChars: Math.max(0, Number(read.subtitleChars) || 0),
      subtitleUsedChars: Math.max(0, Number(read.subtitleUsedChars) || 0),
      subtitleChunks: Math.max(0, Number(read.subtitleChunks) || 0),
      subtitleTruncated: !!read.subtitleTruncated,
      ...(read.subtitleLang ? { subtitleLang: String(read.subtitleLang).slice(0, 16) } : {}),

      comments: Math.max(0, Number(read.comments) || 0),
      commentsUsed: Math.max(0, Number(read.commentsUsed) || 0),
      ...(read.commentSort ? { commentSort: String(read.commentSort).slice(0, 12) } : {}),
      commentsTruncated: !!read.commentsTruncated,
      frames: Math.max(0, Number(read.frames) || 0),


      audio: !!read.audio,
      ...(read.audio ? {
        audioHeard: !!read.audioHeard,
        audioTranscript: !!read.audioTranscript,

        audioSegments: Array.isArray(read.audioSegments) ? read.audioSegments.slice(0, 8).map(s => ({
          start: Number(s.start) || 0, end: Number(s.end) || 0, seconds: Number(s.seconds) || 0,
          page: Number(s.page) || 1, trackId: Number(s.trackId) || 0,
          method: String(s.method || ''), chars: Number(s.chars) || 0,
          speechRatio: Number(s.speechRatio) || 0, key: String(s.key || ''),
          ...(Array.isArray(s.excerpt) ? { excerpt: s.excerpt.slice(0, 6) } : {}),
          ...(s.heard ? { heard: s.heard } : {})
        })) : [],
        ...(read.audioMethods ? { audioMethods: Object.fromEntries(Object.entries(read.audioMethods)
          .map(([k, v]) => [String(k).slice(0, 20), String(v).slice(0, 40)]).slice(0, 6)) } : {}),
        ...(read.audioUncertain ? { audioUncertain: String(read.audioUncertain).slice(0, 300) } : {})
      } : {}),

      ...(read.legacy ? { legacy: true } : {}),
      ...(read.commentsRead ? { commentsRead: true } : {})
    };
    this.db.prepare(`INSERT INTO video_sessions
        (id,bvid,title,owner,url,source,batch,watched_at,read_json,depth,status,cards_new,cards_updated,detail,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,owner=excluded.owner,url=excluded.url,
          read_json=excluded.read_json,depth=excluded.depth,status=excluded.status,
          cards_new=excluded.cards_new,cards_updated=excluded.cards_updated,detail=excluded.detail,
          updated_at=excluded.updated_at`)
      .run(id, String(bvid), clip(title, 300), clip(owner, 120),
        clip(url || `https://www.bilibili.com/video/${bvid}`, 300), clip(source, 40), clip(batch, 40),
        at, JSON.stringify(payload), depthLabel(payload), String(status || 'ok'),
        Number(cards.inserted) || 0, Number(cards.updated) || 0, clip(detail, 400), at, at);
    const session = this.session(id);

    for (const cardId of cards.newIds || []) this.#linkCard(id, cardId, bvid, 'new');
    for (const cardId of cards.updatedIds || []) this.#linkCard(id, cardId, bvid, 'updated');
    for (const cardId of cards.existingIds || []) this.#linkCard(id, cardId, bvid, 'existing');
    return session;
  }


  importActivity(records = []) {
    this.ensure();
    let imported = 0;
    for (const record of records) {
      const bvid = String(record?.bvid || '');
      const at = Number(record?.at) || 0;
      if (!/^BV[0-9A-Za-z]{10}$/.test(bvid) || !at) continue;
      const existing = this.db.prepare('SELECT id FROM video_sessions WHERE bvid=? AND ABS(watched_at-?)<120000 LIMIT 1').get(bvid, at);
      if (existing) continue;
      const detail = String(record?.detail || '');
      try {
        this.recordSession({
          bvid, title: String(record?.title || ''), watchedAt: at,
          source: String(record?.source || 'legacy'), batch: `legacy-${at}`,
          read: { metadata: true, tags: /tags/.test(detail), subtitles: /subtitles/.test(detail),
            subtitleChars: 0, comments: 0, commentsRead: /comments/.test(detail), legacy: true },
          cards: {}, status: record?.ok === 0 || record?.ok === false ? 'failed' : 'ok',
          detail: '由历史活动记录导入；当时的卡片关联和读取字数没有保存'
        });
        imported++;
      } catch {                     }
    }
    return imported;
  }

  #linkCard(sessionId, cardId, bvid, change) {    if (!cardId) return;
    try {
      this.db.prepare(`INSERT INTO video_session_cards(session_id,card_id,bvid,change) VALUES(?,?,?,?)
        ON CONFLICT(session_id,card_id) DO UPDATE SET change=
          CASE WHEN video_session_cards.change='new' THEN 'new' ELSE excluded.change END`)
        .run(sessionId, String(cardId), String(bvid), change);
    } catch {                       }
  }

  session(id) {
    this.ensure();
    const row = this.db.prepare('SELECT * FROM video_sessions WHERE id=?').get(String(id));
    return row ? this.#sessionView(row) : null;
  }

  sessionForBvid(bvid, { withinMs = 6 * 3600 * 1000 } = {}) {
    this.ensure();
    const row = this.db.prepare('SELECT * FROM video_sessions WHERE bvid=? AND watched_at>=? ORDER BY watched_at DESC LIMIT 1')
      .get(String(bvid), this.now() - Math.max(60000, Number(withinMs) || 0));
    return row ? this.#sessionView(row) : null;
  }

  #sessionView(row) {
    const read = (() => { try { return JSON.parse(row.read_json) || {}; } catch { return {}; } })();
    return {
      id: row.id, bvid: row.bvid, title: row.title, owner: row.owner, url: row.url,
      source: row.source, batch: row.batch, watchedAt: Number(row.watched_at),
      read, depth: row.depth, caveats: readCaveats(read),
      status: row.status, statusLabel: SESSION_STATUS_LABEL[row.status] || row.status,
      cards: { inserted: Number(row.cards_new) || 0, updated: Number(row.cards_updated) || 0 },
      detail: row.detail,
      legacy: String(row.detail || '').startsWith('由历史活动记录导入')
    };
  }


  note({ sessionId = '', bvid = '', kind = 'reflection', text = '', origin = 'model', cardId = '' } = {}) {
    this.ensure();
    const body = clean(text).slice(0, 1200);
    if (body.length < 2) throw Error('VIDEO_NOTE_EMPTY');
    const type = NOTE_KINDS.includes(kind) ? kind : 'reflection';
    let targetBvid = String(bvid || '');
    if (!/^BV[0-9A-Za-z]{10}$/.test(targetBvid) && sessionId) targetBvid = this.session(sessionId)?.bvid || '';
    if (!/^BV[0-9A-Za-z]{10}$/.test(targetBvid)) throw Error('BILI_BVID_INVALID');
    let session = sessionId ? this.session(sessionId) : null;
    if (!session) session = this.sessionForBvid(targetBvid, { withinMs: 12 * 3600 * 1000 });
    const id = hash([targetBvid, type, body]).slice(0, 24);
    const existing = this.db.prepare('SELECT * FROM video_notes WHERE id=?').get(id);
    if (existing && existing.status === 'active') {

      if (session?.id) {
        try {
          this.db.prepare('INSERT INTO video_note_reuse(session_id,note_id,at) VALUES(?,?,?) ON CONFLICT(session_id,note_id) DO UPDATE SET at=excluded.at')
            .run(session.id, existing.id, this.now());
        } catch {                }
      }
      return { note: this.#noteView(existing), created: false, reason: 'same_text', reused: true };
    }
    const at = this.now();


    const scope = JSON.stringify({
      depth: session?.depth || '', caveats: session?.caveats || [],
      subtitles: !!session?.read?.subtitles, subtitleChars: Number(session?.read?.subtitleChars) || 0,
      subtitleUsedChars: Number(session?.read?.subtitleUsedChars) || 0,
      comments: Number(session?.read?.comments) || 0, frames: Number(session?.read?.frames) || 0,
      audio: !!session?.read?.audio, legacy: !!session?.read?.legacy, at
    });
    this.db.prepare(`INSERT INTO video_notes(id,session_id,bvid,kind,text,origin,card_id,status,version,scope_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'active',1,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status='active',session_id=excluded.session_id,text=excluded.text,
          scope_json=excluded.scope_json,updated_at=excluded.updated_at,version=video_notes.version+1`)
      .run(id, session?.id || '', targetBvid, type, body, clip(origin, 20), String(cardId || ''), scope, at, at);
    return { note: this.#noteView(this.db.prepare('SELECT * FROM video_notes WHERE id=?').get(id)), created: !existing, reason: existing ? 'restored' : 'created' };
  }

  #noteView(row) {
    if (!row) return null;
    const scope = (() => { try { return JSON.parse(row.scope_json || '') || null; } catch { return null; } })();
    return {
      id: row.id, sessionId: row.session_id, bvid: row.bvid, kind: row.kind,
      kindLabel: NOTE_KIND_LABEL[row.kind] || row.kind, text: row.text, origin: row.origin,
      cardId: row.card_id, status: row.status, version: Number(row.version) || 1,

      scope: scope || null,
      scopeLabel: scope ? (scope.depth || '依据未记录') : '写的时候没记录依据（旧笔记）',
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at)
    };
  }

  getNote(id) {
    this.ensure();
    return this.#noteView(this.db.prepare('SELECT * FROM video_notes WHERE id=?').get(String(id)));
  }

  updateNote(id, { text = '', kind = '', reason = '' } = {}) {
    this.ensure();
    const row = this.db.prepare('SELECT * FROM video_notes WHERE id=?').get(String(id));
    if (!row || row.status !== 'active') throw Error('VIDEO_NOTE_NOT_FOUND');
    const body = clean(text || row.text).slice(0, 1200);
    const type = NOTE_KINDS.includes(kind) ? kind : row.kind;
    if (body === row.text && type === row.kind) return { note: this.#noteView(row), changed: false };
    const at = this.now();
    this.db.prepare('INSERT INTO video_note_history(id,note_id,kind,text,at,reason) VALUES(?,?,?,?,?,?)')
      .run(hash([row.id, at, body]).slice(0, 24), row.id, row.kind, row.text, at, clip(reason, 200));
    this.db.prepare('UPDATE video_notes SET text=?,kind=?,version=version+1,updated_at=? WHERE id=?')
      .run(body, type, at, row.id);
    return { note: this.getNote(row.id), changed: true };
  }


  deleteNote(id, { reason = '' } = {}) {
    this.ensure();
    const row = this.db.prepare('SELECT * FROM video_notes WHERE id=?').get(String(id));
    if (!row || row.status !== 'active') throw Error('VIDEO_NOTE_NOT_FOUND');
    const at = this.now();
    this.db.prepare('INSERT INTO video_note_history(id,note_id,kind,text,at,reason) VALUES(?,?,?,?,?,?)')
      .run(hash([row.id, at, 'delete']).slice(0, 24), row.id, row.kind, row.text, at, clip(reason || '删除', 200));
    this.db.prepare("UPDATE video_notes SET status='deleted',version=version+1,updated_at=? WHERE id=?").run(at, row.id);
    return { note: this.#noteView({ ...row, status: 'deleted' }), deleted: true };
  }

  noteHistory(id) {
    this.ensure();
    const rows = this.db.prepare('SELECT * FROM video_note_history WHERE note_id=? ORDER BY at DESC LIMIT 20').all(String(id));
    return rows.map(row => ({ at: Number(row.at), kind: row.kind, text: row.text, reason: row.reason }));
  }

  notes({ bvid = '', kind = '', q = '', from = 0, to = 0, limit = 50, offset = 0 } = {}) {
    this.ensure();
    const where = ["status='active'"];
    const args = [];
    if (bvid) { where.push('bvid=?'); args.push(String(bvid)); }
    if (NOTE_KINDS.includes(kind)) { where.push('kind=?'); args.push(kind); }
    if (from) { where.push('created_at>=?'); args.push(Number(from)); }
    if (to) { where.push('created_at<=?'); args.push(Number(to)); }
    if (q) { where.push('text LIKE ?'); args.push('%' + String(q).slice(0, 60) + '%'); }
    const rows = this.db.prepare(`SELECT * FROM video_notes WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, Math.max(1, Math.min(200, Number(limit) || 50)), Math.max(0, Number(offset) || 0));
    return rows.map(row => this.#noteView(row));
  }

  notesForSession(sessionId) {
    this.ensure();
    return this.db.prepare("SELECT * FROM video_notes WHERE session_id=? AND status='active' ORDER BY created_at")
      .all(String(sessionId)).map(row => this.#noteView(row));
  }


  recordAction({ bvid = '', kind = '', state = 'ok', reason = '', source = '', chat = '', detail = '' } = {}) {
    this.ensure();
    const type = String(kind || '').trim().slice(0, 24);
    if (!type) throw Error('VIDEO_ACTION_KIND_REQUIRED');
    const at = this.now();
    const id = hash([bvid, type, at, reason]).slice(0, 24);
    try {
      this.db.prepare(`INSERT INTO video_actions(id,bvid,kind,state,reason,source,chat,detail,at)
          VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(id, String(bvid || ''), type, clip(state, 20) || 'ok', clip(reason, 200),
          clip(source, 20), clip(chat, 40), clip(detail, 200), at);
    } catch { return null; }
    return { id, bvid: String(bvid || ''), kind: type, state: clip(state, 20) || 'ok',
      reason: clip(reason, 200), source: clip(source, 20), at };
  }

  actionsForBvid(bvid, { limit = 10 } = {}) {
    this.ensure();
    return this.db.prepare('SELECT * FROM video_actions WHERE bvid=? ORDER BY at DESC LIMIT ?')
      .all(String(bvid), Math.max(1, Math.min(50, Number(limit) || 10))).map(this.#actionView);
  }

  recentActions({ limit = 20, kind = '', bvid = '' } = {}) {
    this.ensure();
    const where = ['1=1'];
    const args = [];
    if (bvid) { where.push('bvid=?'); args.push(String(bvid)); }
    if (kind) { where.push('kind=?'); args.push(String(kind).slice(0, 24)); }
    return this.db.prepare(`SELECT * FROM video_actions WHERE ${where.join(' AND ')} ORDER BY at DESC LIMIT ?`)
      .all(...args, Math.max(1, Math.min(100, Number(limit) || 20))).map(this.#actionView);
  }

  #actionView(row) {
    return { id: row.id, bvid: row.bvid, kind: row.kind, state: row.state,
      reason: row.reason, source: row.source, chat: row.chat, detail: row.detail, at: Number(row.at) };
  }


  attachFrames({ bvid, sessionId = '', frames = [], batch = '', kind = 'frame', near = null } = {}) {
    this.ensure();
    if (!/^BV[0-9A-Za-z]{10}$/.test(String(bvid || ''))) return [];
    let session = sessionId ? this.session(sessionId) : this.sessionForBvid(bvid, { withinMs: 6 * 3600 * 1000 });
    const out = [];
    for (const frame of frames) {
      if (!frame?.path) continue;
      const id = hash([bvid, String(frame.at ?? frame.atMs ?? 0), frame.path]).slice(0, 24);
      const at = Number(frame.at ?? frame.atMs ?? 0) || 0;
      const created = this.now();
      this.db.prepare(`INSERT INTO video_assets(id,session_id,bvid,kind,path,at_ms,batch,origin_url,license,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET session_id=CASE WHEN excluded.session_id<>'' THEN excluded.session_id ELSE video_assets.session_id END`)
        .run(id, session?.id || '', String(bvid), String(kind || 'frame'), String(frame.path),
          Math.round(at * 1000), clip(batch, 40), String(frame.originUrl || ''), String(frame.license || ''), created);

      const hit = near && at >= Number(near.start || 0) && at <= Number(near.end || 0) ? near : null;
      out.push({ id, bvid, path: frame.path, at, kind, sessionId: session?.id || '',
        ...(hit ? { audio: { start: Number(hit.start), end: Number(hit.end),
          text: String(hit.text || '').slice(0, 400), key: String(hit.key || '') } } : {}) });
    }
    if (out.length && session) {
      const seenFrames = Number(session.read?.frames) || 0;
      const read = { ...session.read, frames: Math.max(seenFrames, out.length) };
      this.db.prepare('UPDATE video_sessions SET read_json=?,depth=?,updated_at=? WHERE id=?')
        .run(JSON.stringify(read), depthLabel(read), this.now(), session.id);
    }
    return out;
  }


  recordAudio({ bvid = '', sessionId = '', segment = {}, heard = false, transcript = null,
    method = 'asr', uncertain = '', hearing = null } = {}) {
    this.ensure();
    if (!/^BV[0-9A-Za-z]{10}$/.test(String(bvid || ''))) return null;
    const session = sessionId ? this.session(sessionId) : this.sessionForBvid(bvid, { withinMs: 12 * 3600 * 1000 });
    if (!session) return null;
    const read = { ...session.read };
    const segs = Array.isArray(read.audioSegments) ? [...read.audioSegments] : [];
    const entry = {
      start: Number(segment.start) || 0, end: Number(segment.end) || 0,
      seconds: Number(segment.seconds) || Math.max(0, (Number(segment.end) || 0) - (Number(segment.start) || 0)),
      page: Number(segment.page) || 1, trackId: Number(segment.trackId) || 0,
      method: String(method || 'asr').slice(0, 20),
      chars: Math.max(0, Number(transcript?.chars) || 0),
      speechRatio: Math.max(0, Number(transcript?.speechRatio) || 0),


      ...(transcript?.vad ? { vad: String(transcript.vad).slice(0, 16) } : {}),
      key: String(segment.key || '').slice(0, 32),


      ...(hearing && hearing.ok ? {
        heard: {
          by: 'audio-model', model: String(hearing.model || '').slice(0, 40),
          quant: String(hearing.quant || '').slice(0, 12), device: String(hearing.device || '').slice(0, 12),
          focus: String(hearing.focus || 'sound').slice(0, 12),
          heardSeconds: Number(hearing.heardSeconds) || Number(hearing.audioSeconds) || 0,
          chunks: Number(hearing.chunks) || 1, truncated: !!hearing.truncated, unsure: !!hearing.unsure,

          ...(hearing.speechCheck?.checked ? { speechAgrees: hearing.speechCheck.agree !== false } : {}),

          ...(hearing.speechCheck?.langMismatch ? { langClaim: String(hearing.speechCheck.langClaim || '').slice(0, 8) } : {}),
          note: String(hearing.answer || '').slice(0, 400)
        }
      } : {}),


      ...(Array.isArray(transcript?.segments) && transcript.segments.length
        ? { excerpt: transcript.segments.slice(0, 6).map(x => ({ at: Number(x.start) || 0,
          text: String(x.text || '').slice(0, 120) })) }
        : {})
    };

    const index = segs.findIndex(s => s.key && s.key === entry.key);
    if (index >= 0) segs[index] = entry; else segs.push(entry);
    read.audio = true;
    read.audioSegments = segs.slice(-8);
    read.audioTranscript = !!(read.audioTranscript || (transcript && transcript.ok));


    read.audioHeardLast = !!heard;
    read.audioHeard = !!(read.audioHeard || heard);
    read.audioMethods = { ...(read.audioMethods || {}), [entry.key || `${entry.start}-${entry.end}`]: method };
    if (uncertain) read.audioUncertain = String(uncertain).slice(0, 300);
    this.db.prepare('UPDATE video_sessions SET read_json=?,depth=?,updated_at=? WHERE id=?')
      .run(JSON.stringify(read), depthLabel(read), this.now(), session.id);
    return this.session(session.id);
  }

  assetsForBvid(bvid) {
    this.ensure();
    return this.db.prepare('SELECT * FROM video_assets WHERE bvid=? ORDER BY created_at DESC')
      .all(String(bvid)).map(this.#assetView);
  }


  recentAssets(limit = 12) {
    this.ensure();
    const rows = this.db.prepare(`SELECT a.*,s.title AS session_title FROM video_assets a
      LEFT JOIN video_sessions s ON s.id=a.session_id ORDER BY a.created_at DESC LIMIT ?`)
      .all(Math.max(1, Math.min(50, Number(limit) || 12)));
    return rows.map(row => ({ ...this.#assetView(row), title: row.session_title || '' }));
  }

  #assetView(row) {
    return { id: row.id, bvid: row.bvid, sessionId: row.session_id, kind: row.kind,
      path: row.path, at: Math.round((Number(row.at_ms) || 0) / 1000), batch: row.batch,
      originUrl: row.origin_url, license: row.license, createdAt: Number(row.created_at) };
  }


  saveSubtitleLines({ bvid = '', page = 1, lang = '', lines = [] } = {}) {
    this.ensure();
    if (!/^BV[0-9A-Za-z]{10}$/.test(String(bvid || '')) || !Array.isArray(lines) || !lines.length) return 0;
    const at = this.now();
    const tx = this.db.prepare('DELETE FROM video_subtitle_lines WHERE bvid=? AND page=?');
    tx.run(String(bvid), Number(page) || 1);
    const insert = this.db.prepare(`INSERT OR REPLACE INTO video_subtitle_lines
      (bvid,page,idx,start_ms,end_ms,text,lang,created_at) VALUES(?,?,?,?,?,?,?,?)`);
    let count = 0;
    for (const line of lines) {
      const text = String(line.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      insert.run(String(bvid), Number(page) || 1, count, Math.round((Number(line.start) || 0) * 1000),
        Math.round((Number(line.end) || 0) * 1000), text.slice(0, 500), String(lang || '').slice(0, 16), at);
      count++;
    }
    return count;
  }

  subtitleLines({ bvid = '', page = 1, from = 0, to = 0, limit = 40 } = {}) {
    this.ensure();
    if (!/^BV[0-9A-Za-z]{10}$/.test(String(bvid || ''))) return { total: 0, lines: [] };
    const where = ['bvid=?'];
    const args = [String(bvid)];
    if (Number(page)) { where.push('page=?'); args.push(Number(page)); }
    if (Number(to) > 0) { where.push('start_ms<?'); args.push(Math.round(Number(to) * 1000)); }
    const all = this.db.prepare(`SELECT * FROM video_subtitle_lines WHERE ${where.join(' AND ')} ORDER BY page,idx`).all(...args);
    const fromMs = Math.round((Number(from) || 0) * 1000);
    const picked = fromMs > 0 ? all.filter(line => line.end_ms >= fromMs) : all;
    return { total: all.length,
      lines: picked.slice(0, Math.max(1, Math.min(200, Number(limit) || 40))).map(line => ({
        index: line.idx + 1, start: line.start_ms / 1000, end: line.end_ms / 1000,
        text: line.text, page: line.page
      })) };
  }

  videoDigest({ bvid = '', q = '', from = 0, to = 0, kind = '', limit = 20, offset = 0 } = {}) {
    this.ensure();
    const where = ['1=1'];
    const args = [];
    if (bvid) { where.push('bvid=?'); args.push(String(bvid)); }
    if (from) { where.push('watched_at>=?'); args.push(Number(from)); }
    if (to) { where.push('watched_at<=?'); args.push(Number(to)); }
    if (q) {


      where.push(`(title LIKE ? OR bvid LIKE ?
        OR id IN (SELECT session_id FROM video_notes WHERE text LIKE ?)
        OR read_json LIKE ?)`);
      args.push('%' + q + '%', '%' + q + '%', '%' + q + '%', '%' + q + '%');
    }
    const sessions = this.db.prepare(`SELECT * FROM video_sessions WHERE ${where.join(' AND ')}
      ORDER BY watched_at DESC LIMIT ? OFFSET ?`)
      .all(...args, Math.max(1, Math.min(100, Number(limit) || 20)), Math.max(0, Number(offset) || 0));
    const total = Number(this.db.prepare(`SELECT COUNT(*) n FROM video_sessions WHERE ${where.join(' AND ')}`).get(...args)?.n) || 0;
    const rows = sessions.map(row => {
      const session = this.#sessionView(row);
      const notes = this.sessionNotes(row.id, kind);
      const cards = this.sessionCards(row.id);
      const assets = this.db.prepare('SELECT * FROM video_assets WHERE session_id=? OR (session_id=\'\' AND bvid=?) ORDER BY at_ms')
        .all(row.id, row.bvid).map(this.#assetView);
      const reused = this.db.prepare('SELECT note_id FROM video_note_reuse WHERE session_id=?').all(row.id).map(x => x.note_id);
      return {
        session, notes, cards, assets, reusedNotes: reused,
        actions: this.actionsForBvid(row.bvid, { limit: 5 }),
        summary: this.#summary(session, notes, cards, assets, reused.length)
      };
    }).filter(row => !kind || row.notes.some(note => note.kind === kind));
    return { total, rows };
  }

  #summary(session, notes, cards, assets, reused = 0) {
    if (session.legacy && !notes.length && !cards.length) {
      return { state: 'legacy', label: '历史记录：当时只留下活动日志，没有保存她的笔记或卡片关联',
        newCards: 0, updatedCards: 0, reusedNotes: 0, frames: assets.length };
    }
    const state = notes.length ? 'noted' : reused ? 'reused' : cards.length ? 'cards_only' : session.status === 'skipped' ? 'cached' : 'empty';
    return {
      state,
      label: state === 'noted' ? `形成 ${notes.length} 条笔记`
        : state === 'reused' ? `这次没有新笔记，只是引用已有记忆 ${reused} 条`
          : state === 'cards_only' ? '只有知识卡，还没有她自己的想法'
            : state === 'cached' ? '内容没变，这次没有新知识' : '这次没有形成新记忆',
      newCards: Number(session.cards.inserted) || 0,
      updatedCards: Number(session.cards.updated) || 0,
      reusedNotes: Number(reused) || 0,
      frames: assets.length
    };
  }


  knownForBvid(bvid, { cardLimit = 8, lineLimit = 60 } = {}) {
    this.ensure();
    const id = String(bvid || '');
    if (!/^BV[0-9A-Za-z]{10}$/.test(id)) {
      return { cards: [], subtitleLines: 0, subtitleSample: '', depth: '', watchedAt: 0 };
    }
    const cards = (() => {
      try {
        return this.db.prepare(`SELECT id,kind,text,importance,updated_at FROM bili_cards
          WHERE bvid=? AND status='active' ORDER BY importance DESC, updated_at DESC LIMIT ?`)
          .all(id, Math.max(1, Math.min(50, Number(cardLimit) || 8)))
          .map(row => ({ id: row.id, kind: row.kind, text: row.text,
            importance: Number(row.importance) || 0, updatedAt: Number(row.updated_at) || 0 }));
      } catch { return []; }
    })();
    const subs = (() => {

      try { return this.subtitleLines({ bvid: id, page: 0, limit: lineLimit }); }
      catch { return { total: 0, lines: [] }; }
    })();
    const session = (() => {
      try {
        return this.db.prepare(`SELECT depth,watched_at FROM video_sessions
          WHERE bvid=? AND status='ok' ORDER BY watched_at DESC LIMIT 1`).get(id) || null;
      } catch { return null; }
    })();
    return {
      cards,
      subtitleLines: Number(subs?.total) || 0,
      subtitleSample: (subs?.lines || []).map(line => String(line.text || '').trim())
        .filter(Boolean).join(' ').slice(0, 600),
      depth: String(session?.depth || ''),
      watchedAt: Number(session?.watched_at) || 0
    };
  }

  sessionCards(sessionId) {
    this.ensure();
    const links = this.db.prepare('SELECT card_id,change FROM video_session_cards WHERE session_id=?').all(String(sessionId));
    if (!links.length) return [];
    const ids = links.map(link => link.card_id);
    const rows = this.db.prepare(`SELECT id,bvid,page,kind,text,importance,status,updated_at FROM bili_cards
      WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    const byId = new Map(rows.map(row => [row.id, row]));
    return links.map(link => {
      const row = byId.get(link.card_id);
      if (!row) return { id: link.card_id, change: link.change, missing: true, kind: 'unknown', text: '这条卡片的原始记录已不在本机（可能被清理或删除）' };
      return { id: row.id, bvid: row.bvid, page: row.page, kind: row.kind, text: row.text,
        importance: row.importance, status: row.status, updatedAt: Number(row.updated_at), change: link.change };
    });
  }

  sessionNotes(sessionId, kind = '') {
    this.ensure();
    const args = [String(sessionId)];
    let sql = "SELECT * FROM video_notes WHERE session_id=? AND status='active'";
    if (NOTE_KINDS.includes(kind)) { sql += ' AND kind=?'; args.push(kind); }
    return this.db.prepare(sql + ' ORDER BY created_at').all(...args).map(row => this.#noteView(row));
  }

  stats() {
    this.ensure();
    const one = sql => Number(this.db.prepare(sql).get()?.n) || 0;
    return {
      sessions: one('SELECT COUNT(*) n FROM video_sessions'),
      videos: one('SELECT COUNT(DISTINCT bvid) n FROM video_sessions'),
      notes: one("SELECT COUNT(*) n FROM video_notes WHERE status='active'"),
      knowledge: one("SELECT COUNT(*) n FROM video_notes WHERE status='active' AND kind='knowledge'"),
      reflections: one("SELECT COUNT(*) n FROM video_notes WHERE status='active' AND kind='reflection'"),
      assets: one('SELECT COUNT(*) n FROM video_assets'),
      actions: one('SELECT COUNT(*) n FROM video_actions')
    };
  }
}
