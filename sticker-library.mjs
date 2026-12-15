import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const EXTENSIONS = ['jpg', 'png', 'gif', 'webp'];
const MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_ITEMS = 4000;

export const STICKER_SCOPE = 'sticker';

const hasChinese = text => /[\p{Script=Han}]/u.test(String(text || ''));
function termsOf(text) {
  const words = String(text || '').toLowerCase().match(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu) || [];
  return [...new Set(words.flatMap(word => hasChinese(word) && word.length > 2
    ? Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))
    : [word]))].slice(0, 20);
}


export const USAGES = ['meme', 'work', 'unknown'];


const PLACEHOLDER_LABEL = /^\[?图片\]?$/;
const WORK_HINT = /截屏|截图|屏幕|显示器|电脑屏|手机屏|桌面|代码|终端|命令行|报错|崩溃|日志|配置|设置页|表格|excel|word|pdf|ppt|文档|课表|选课|成绩|作业|论文|邮件|会议|合同|发票|网页|界面|菜单|按钮|架构图|流程图|报告|公告|聊天记录/i;
const MEME_STRONG = /表情包|表情|斗图|梗|贴纸|沙雕|搞笑|动图|meme|sticker/i;
const MEME_HINT = /可爱|萌|猫|狗|动漫|二次元|q版|插画|笑死|哈哈|emoji|像素|卡通|手绘|漫画|绘本|贴纸/i;
export function classifyUsage({ kind = 'sticker', sticker = false, source = '', animated = false, label = '', description = '', prompt = '' } = {}) {
  const text = [label, description, prompt].filter(Boolean).join('\n');
  if (WORK_HINT.test(text)) return 'work';
  if (kind === 'generated') {


    return (MEME_STRONG.test(text) || MEME_HINT.test(text)) ? 'meme' : 'unknown';
  }
  if (sticker || source === 'mface' || animated) return 'meme';
  return MEME_HINT.test(text) ? 'meme' : 'unknown';
}


export class StickerLibrary {
  constructor({ db, root, queue = null, embed = null, frames = null, maxItems = DEFAULT_MAX_ITEMS, now = () => Date.now() } = {}) {
    this.db = db; this.queue = queue; this.embed = embed; this.frameGrabber = frames; this.now = now;
    this.dir = path.join(root, 'data', 'stickers');
    this.maxItems = Math.max(50, Number(maxItems) || DEFAULT_MAX_ITEMS);
    this.ready = false;
  }
  ensure() {
    if (this.ready || !this.db) return this;
    this.db.exec(`CREATE TABLE IF NOT EXISTS sticker_items(
        id TEXT PRIMARY KEY,kind TEXT NOT NULL,chat TEXT NOT NULL,user TEXT NOT NULL DEFAULT '',
        label TEXT NOT NULL DEFAULT '',description TEXT NOT NULL DEFAULT '',prompt TEXT NOT NULL DEFAULT '',
        extension TEXT NOT NULL DEFAULT 'jpg',width INTEGER NOT NULL DEFAULT 0,height INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,animated INTEGER NOT NULL DEFAULT 0,seen INTEGER NOT NULL DEFAULT 1,
        uses INTEGER NOT NULL DEFAULT 0,at INTEGER NOT NULL,last_used_at INTEGER NOT NULL DEFAULT 0,
        usage TEXT NOT NULL DEFAULT '',updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sticker_items_time ON sticker_items(at DESC);
      CREATE TABLE IF NOT EXISTS sticker_sends(chat TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sticker_sends_chat ON sticker_sends(chat,at DESC);`);


    try {
      const columns = this.db.prepare('PRAGMA table_info(sticker_items)').all().map(row => row.name);
      if (!columns.includes('frames')) this.db.exec('ALTER TABLE sticker_items ADD COLUMN frames INTEGER NOT NULL DEFAULT 0');
      if (!columns.includes('duration_ms')) this.db.exec('ALTER TABLE sticker_items ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0');

      if (!columns.includes('usage')) this.db.exec("ALTER TABLE sticker_items ADD COLUMN usage TEXT NOT NULL DEFAULT ''");
    } catch {                                                             }
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch {                                          }
    this.ready = true; return this;
  }
  count() {
    this.ensure();
    try { return Number(this.db.prepare('SELECT COUNT(*) n FROM sticker_items').get()?.n) || 0; } catch { return 0; }
  }
  filePath(item) {
    const ext = EXTENSIONS.includes(String(item?.extension)) ? item.extension : 'jpg';
    return path.join(this.dir, `${item.id}.${ext}`);
  }

  store(sourcePath, id, extension) {
    const dest = path.join(this.dir, `${id}.${extension}`);
    if (fs.existsSync(dest)) return dest;
    fs.mkdirSync(this.dir, { recursive: true });
    try { fs.linkSync(sourcePath, dest); }
    catch { fs.copyFileSync(sourcePath, dest); }
    return dest;
  }
  index(item) {
    if (!this.queue || !item?.id) return;
    const text = [item.label, item.description, item.prompt].filter(Boolean).join('；').trim();
    if (text.length < 2) return;
    try { this.queue.enqueue({ kind: 'sticker', id: item.id, chat: STICKER_SCOPE, text: text.slice(0, 400) }); }
    catch {                                                           }
  }

  upsert({ id, kind, chat, user = '', label = '', description = '', prompt = '', extension = 'jpg',
    width = 0, height = 0, bytes = 0, animated = false, usage = '' }) {
    this.ensure();
    const at = this.now();
    this.db.prepare(`INSERT INTO sticker_items
        (id,kind,chat,user,label,description,prompt,extension,width,height,bytes,animated,usage,seen,uses,at,last_used_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1,0,?,0,?)
        ON CONFLICT(id) DO UPDATE SET
          seen=sticker_items.seen+1,
          label=CASE WHEN excluded.label<>'' THEN excluded.label ELSE sticker_items.label END,
          description=CASE WHEN excluded.description<>'' THEN excluded.description ELSE sticker_items.description END,
          prompt=CASE WHEN excluded.prompt<>'' THEN excluded.prompt ELSE sticker_items.prompt END,
          user=CASE WHEN sticker_items.user='' AND excluded.user<>'' THEN excluded.user ELSE sticker_items.user END,
          usage=CASE WHEN sticker_items.usage='' THEN excluded.usage ELSE sticker_items.usage END,
          updated_at=excluded.updated_at`)
      .run(String(id).slice(0, 64), kind === 'generated' ? 'generated' : 'sticker', String(chat).slice(0, 40), String(user).slice(0, 40),
        String(label).slice(0, 80), String(description).slice(0, 240), String(prompt).slice(0, 300),
        EXTENSIONS.includes(extension) ? extension : 'jpg', Number(width) || 0, Number(height) || 0,
        Number(bytes) || 0, animated ? 1 : 0, USAGES.includes(usage) ? usage : '', at, at);
    return this.get(id);
  }
  get(id) {
    this.ensure();
    try { return this.db.prepare('SELECT * FROM sticker_items WHERE id=?').get(String(id).slice(0, 64)) || null; }
    catch { return null; }
  }


  collect(items, { chat, user = '', text = '', description = '', origin = '', allowAny = false } = {}) {
    this.ensure();
    if (!Array.isArray(items) || !items.length) return [];
    const saved = [];
    for (const item of items) {
      if (!item?.sticker && item?.source !== 'mface' && !allowAny) continue;
      if (!/^[a-f0-9]{8,64}$/.test(String(item.id || ''))) continue;
      if (!item.path || !fs.existsSync(item.path)) continue;
      if (Number(item.bytes) > MAX_BYTES) continue;
      if (this.count() >= this.maxItems && !this.get(item.id)) continue;
      try {
        const extension = EXTENSIONS.includes(item.extension) ? item.extension : 'jpg';
        this.store(item.path, item.id, extension);
        const label = String(text || '').replace(/\[表情[^\]]*\]|\[动画表情\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
        const usage = classifyUsage({ kind: 'sticker', sticker: !!item.sticker, source: String(item.source || ''),
          animated: !!item.animated, label, description });
        const row = this.upsert({ id: item.id, kind: 'sticker', chat, user, label, description, extension,
          width: item.width, height: item.height, bytes: item.bytes, animated: item.animated, usage });
        this.index(row); saved.push(row);
      } catch {                                                      }
    }
    return saved;
  }

  addGenerated({ file, prompt = '', chat = '', user = '', width = 0, height = 0, usage = '' } = {}) {
    this.ensure();
    if (!file || !fs.existsSync(file)) throw Error('STICKER_SOURCE_MISSING');
    const bytes = fs.statSync(file).size;
    if (bytes > MAX_BYTES) throw Error('STICKER_TOO_LARGE');
    const extension = (path.extname(file).slice(1) || 'png').toLowerCase();
    if (!EXTENSIONS.includes(extension)) throw Error('STICKER_FORMAT_REJECTED');
    const id = createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 24);
    this.store(file, id, extension);
    const label = String(prompt || '').slice(0, 60);
    const row = this.upsert({ id, kind: 'generated', chat, user, prompt, extension, bytes, width, height, label,
      description: '', usage: usage || classifyUsage({ kind: 'generated', label, prompt }) });
    this.index(row); return this.get(id);
  }

  tag(id, description, usage = '') {
    this.ensure();
    const row = this.get(id);
    if (!row) throw Error('STICKER_NOT_FOUND');
    const text = String(description || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (text.length < 2) throw Error('STICKER_DESCRIPTION_EMPTY');
    this.db.prepare('UPDATE sticker_items SET description=?,label=CASE WHEN label=\'\' THEN ? ELSE label END,updated_at=? WHERE id=?')
      .run(text, text.slice(0, 60), this.now(), row.id);
    if (USAGES.includes(usage)) this.setUsage(row.id, usage);
    else if (!row.usage) {

      this.setUsage(row.id, classifyUsage({ kind: row.kind, sticker: row.kind !== 'generated', animated: !!row.animated,
        label: row.label, description: text, prompt: row.prompt }));
    }
    const next = this.get(row.id); this.index(next); return next;
  }

  setUsage(id, usage) {
    this.ensure();
    if (!USAGES.includes(usage)) throw Error('STICKER_USAGE_INVALID');
    this.db.prepare('UPDATE sticker_items SET usage=?,updated_at=? WHERE id=?').run(usage, this.now(), String(id).slice(0, 64));
    return this.get(id);
  }


  relabel(id, { description = '', label = '' } = {}) {
    this.ensure();
    const row = this.get(id);
    if (!row) throw Error('STICKER_NOT_FOUND');
    const text = String(description || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (text.length < 2) throw Error('STICKER_DESCRIPTION_EMPTY');
    const wanted = String(label || text).replace(/\s+/g, ' ').trim().slice(0, 60);
    const current = String(row.label || '').trim();
    const keep = current && !PLACEHOLDER_LABEL.test(current) ? current : wanted;
    this.db.prepare('UPDATE sticker_items SET description=?,label=?,updated_at=? WHERE id=?')
      .run(text, keep, this.now(), row.id);
    const next = this.get(row.id); this.index(next); return next;
  }

  unlabeled(limit = 50) {
    this.ensure();
    try {
      return this.db.prepare(`SELECT * FROM sticker_items
          WHERE description='' OR label='' OR label='[图片]'
          ORDER BY uses ASC, at ASC LIMIT ?`).all(Math.max(1, Math.min(500, Number(limit) || 50)));
    } catch { return []; }
  }

  memeOk(row) {
    return String(row?.usage || '') === 'meme';
  }
  markUsed(id) {
    this.ensure();
    try { this.db.prepare('UPDATE sticker_items SET uses=uses+1,last_used_at=?,updated_at=? WHERE id=?')
      .run(this.now(), this.now(), String(id).slice(0, 64)); } catch {                                 }
  }


  canSend(chat, id, { cooldownMs = 30_000, windowMs = 300_000, maxPerWindow = 8 } = {}) {
    this.ensure();
    const now = this.now();
    try {
      const same = this.db.prepare('SELECT at FROM sticker_sends WHERE chat=? AND id=? ORDER BY at DESC LIMIT 1')
        .get(String(chat), String(id));
      if (same && now - Number(same.at) < cooldownMs) {
        return { ok: false, code: 'STICKER_REPEAT_COOLDOWN', retryAfterMs: cooldownMs - (now - Number(same.at)) };
      }
      const recent = Number(this.db.prepare('SELECT COUNT(*) n FROM sticker_sends WHERE chat=? AND at>=?')
        .get(String(chat), now - windowMs)?.n) || 0;
      if (recent >= maxPerWindow) return { ok: false, code: 'STICKER_RATE_LIMIT', retryAfterMs: windowMs };
    } catch {                  }
    return { ok: true };
  }

  lastSendAt(chat) {
    this.ensure();
    try {
      return Number(this.db.prepare('SELECT MAX(at) at FROM sticker_sends WHERE chat=?').get(String(chat))?.at) || 0;
    } catch { return 0; }
  }

  memePool(chat) {
    try { return this.rows().filter(row => this.memeOk(row) && this.usableIn(row, chat)); }
    catch { return []; }
  }
  noteSend(chat, id) {
    this.ensure();
    try {
      this.db.prepare('INSERT INTO sticker_sends(chat,id,at) VALUES(?,?,?)')
        .run(String(chat).slice(0, 40), String(id).slice(0, 64), this.now());
      this.db.prepare('DELETE FROM sticker_sends WHERE at<?').run(this.now() - 7 * 86400000);
    } catch {                      }
  }


  observe(id, description) {
    const row = this.get(id);
    if (!row) return null;
    const text = String(description || '').replace(/\s+/g, ' ').trim();
    if (text.length < 2) return null;
    try { return this.tag(row.id, text); } catch { return null; }
  }


  async framesOf(id) {
    const row = this.get(id);
    if (!row) throw Error('STICKER_NOT_FOUND');
    const file = this.filePath(row);
    if (!fs.existsSync(file)) throw Error('STICKER_SOURCE_MISSING');
    const cached = this.frameGrabber?.cached?.(row.id) || [];


    const loop = Number(this.frameGrabber?.inspect?.(file)?.frames) || 0;
    const wanted = Number(this.frameGrabber?.sampled?.(loop)) || 0;
    if (cached.length && (!wanted || cached.length >= wanted)) {
      return { frames: cached, info: this.#info(row), cached: true };
    }
    if (!row.animated || !this.frameGrabber) return { frames: [file], info: this.#info(row), cached: false, still: true };
    try {
      const result = await this.frameGrabber.grab(file, row.id);
      this.db.prepare('UPDATE sticker_items SET frames=?,duration_ms=?,updated_at=? WHERE id=?')
        .run(result.frames.length, Number(result.info?.durationMs) || 0, this.now(), row.id);
      return { frames: result.frames, info: result.info, cached: false };
    } catch {

      return { frames: [file], info: this.#info(row), cached: false, still: true };
    }
  }
  #info(row) {
    return { frames: Number(row.frames) || 0, durationMs: Number(row.duration_ms) || 0, animated: !!row.animated };
  }


  usableIn(row, chat) {
    return !!row;
  }
  rows() {
    this.ensure();
    try { return this.db.prepare('SELECT * FROM sticker_items ORDER BY seen DESC,at DESC LIMIT ?').all(this.maxItems); }
    catch { return []; }
  }
  vectorSearch(vector, { limit = 8, minSimilarity = 0.42 } = {}) {
    if (!vector?.length || !this.db) return [];
    let rows = [];
    try {
      rows = this.db.prepare(`SELECT subject_id,dimensions,vector FROM embedding_vectors
          WHERE kind='sticker' AND chat=?`).all(STICKER_SCOPE);
    } catch { return []; }
    const out = [];
    for (const row of rows) {
      const dims = Number(row.dimensions) || 0;
      const buffer = row.vector;
      if (!dims || dims !== vector.length || !buffer || buffer.byteLength < dims * 4) continue;
      const other = new Float32Array(buffer.buffer, buffer.byteOffset, dims);
      let sum = 0;
      for (let i = 0; i < dims; i++) sum += vector[i] * other[i];
      if (sum < minSimilarity) continue;
      out.push({ id: row.subject_id, similarity: sum });
    }
    return out.sort((a, b) => b.similarity - a.similarity).slice(0, limit);
  }


  #rotation(rows, { limit = 2 } = {}) {
    const pool = (rows || []).filter(row => this.memeOk(row));
    if (!pool.length) return [];
    const unused = pool.filter(row => !Number(row.uses));
    const candidates = (unused.length ? unused : pool).slice().sort((a, b) =>
      Number(a.uses || 0) - Number(b.uses || 0)
      || Number(a.last_used_at || 0) - Number(b.last_used_at || 0)
      || Number(a.at || 0) - Number(b.at || 0));
    const start = Math.floor(this.now() / 60000) % candidates.length;
    return Array.from({ length: Math.min(Math.max(1, limit), candidates.length) },
      (_, i) => candidates[(start + i) % candidates.length]);
  }
  async search(query, { limit = 5, vector = null, memeOnly = true, rotationLimit = 2 } = {}) {

    const rows = this.rows().filter(row => !memeOnly || this.memeOk(row));
    if (!rows.length) return [];
    const raw = String(query || '').trim().toLowerCase();
    const terms = termsOf(raw);


    if (!terms.length && raw.length >= 1 && raw.length <= 6) terms.push(raw);
    const byId = new Map(rows.map(row => [row.id, row]));
    const lexical = rows.map(row => {
      if (!terms.length) return null;
      const text = [row.label, row.description, row.prompt].join(' ').toLowerCase();
      const hits = terms.filter(term => text.includes(term));
      return hits.length ? { row, score: hits.length / terms.length } : null;
    }).filter(Boolean).sort((a, b) => b.score - a.score).slice(0, 20);
    let semantic = [];
    if (vector) semantic = this.vectorSearch(vector, { limit: 20 });
    else if (this.embed && String(query || '').trim().length >= 2) {
      try { semantic = this.vectorSearch(await this.embed(String(query).trim()), { limit: 20 }); }
      catch { semantic = []; }
    }
    const merged = new Map();
    lexical.forEach((entry, position) => {
      const hit = merged.get(entry.row.id) || { row: entry.row, score: 0, similarity: null, match: [] };
      hit.score += 1 / (60 + position + 1); hit.match.push('wording'); merged.set(entry.row.id, hit);
    });
    semantic.forEach((entry, position) => {
      const row = byId.get(entry.id);
      if (!row) return;
      const hit = merged.get(row.id) || { row, score: 0, similarity: null, match: [] };
      hit.score += 1 / (60 + position + 1); hit.similarity = entry.similarity;
      if (!hit.match.includes('meaning')) hit.match.push('meaning');
      merged.set(row.id, hit);
    });


    const rotation = (lexical.length || semantic.length) ? this.#rotation(rows, { limit: rotationLimit }) : [];
    rotation.forEach((row, position) => {
      const hit = merged.get(row.id) || { row, score: 0, similarity: null, match: [] };
      hit.score += 0.6 / (60 + position + 1);
      if (!hit.match.includes('rotation')) hit.match.push('rotation');
      merged.set(row.id, hit);
    });
    return [...merged.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.min(12, Number(limit) || 5)))
      .map(hit => ({ ...hit.row, similarity: hit.similarity, match: hit.match.join('+') }));
  }

  reindex() {
    let queued = 0;
    for (const row of this.rows()) { this.index(row); queued++; }
    return queued;
  }
  stats() {
    this.ensure();
    try {
      const row = this.db.prepare(`SELECT COUNT(*) items,COALESCE(SUM(uses),0) uses,
          COALESCE(SUM(CASE WHEN kind='generated' THEN 1 ELSE 0 END),0) generated,
          COALESCE(SUM(CASE WHEN description<>'' THEN 1 ELSE 0 END),0) described,
          COALESCE(SUM(CASE WHEN uses=0 THEN 1 ELSE 0 END),0) unused,
          COALESCE(SUM(CASE WHEN description='' OR label='' OR label='[图片]' THEN 1 ELSE 0 END),0) unlabeled,
          COALESCE(SUM(CASE WHEN usage='meme' THEN 1 ELSE 0 END),0) meme,
          COALESCE(SUM(CASE WHEN usage='work' THEN 1 ELSE 0 END),0) work,
          COALESCE(SUM(CASE WHEN usage NOT IN ('meme','work') THEN 1 ELSE 0 END),0) unknown
        FROM sticker_items`).get() || {};
      return { items: Number(row.items) || 0, generated: Number(row.generated) || 0,
        described: Number(row.described) || 0, uses: Number(row.uses) || 0,
        unused: Number(row.unused) || 0, unlabeled: Number(row.unlabeled) || 0,
        meme: Number(row.meme) || 0, work: Number(row.work) || 0, unknown: Number(row.unknown) || 0 };
    } catch { return { items: 0, generated: 0, described: 0, uses: 0, unused: 0, unlabeled: 0, meme: 0, work: 0, unknown: 0 }; }
  }
}
