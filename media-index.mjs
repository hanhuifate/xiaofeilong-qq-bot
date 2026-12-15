const TERM = /[%_\\]/g;
const like = value => `%${String(value).replace(TERM, m => '\\' + m)}%`;
const clamp = (value, max) => String(value ?? '').slice(0, max);


export class MediaIndex {
  constructor(db) {
    this.db = db; this.ready = false;
  }
  ensure() {
    if (this.ready) return this;
    this.db.exec(`CREATE TABLE IF NOT EXISTS media_items(
        chat TEXT NOT NULL,hash TEXT NOT NULL,first_at INTEGER NOT NULL,last_at INTEGER NOT NULL,
        seen INTEGER NOT NULL DEFAULT 1,user TEXT NOT NULL DEFAULT '',message_id TEXT NOT NULL DEFAULT '',
        extension TEXT NOT NULL DEFAULT '',width INTEGER NOT NULL DEFAULT 0,height INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,animated INTEGER NOT NULL DEFAULT 0,saved INTEGER NOT NULL DEFAULT 0,
        label TEXT NOT NULL DEFAULT '',description TEXT NOT NULL DEFAULT '',
        file_state TEXT NOT NULL DEFAULT 'present',updated_at INTEGER NOT NULL,
        PRIMARY KEY(chat,hash));
      CREATE INDEX IF NOT EXISTS media_items_time ON media_items(chat,last_at DESC);
      CREATE INDEX IF NOT EXISTS media_items_hash ON media_items(hash);
      CREATE INDEX IF NOT EXISTS media_items_user ON media_items(chat,user,last_at DESC);`);
    this.ready = true; return this;
  }

  record(item) {
    if (!item?.chat || !/^[a-f0-9]{8,64}$/.test(String(item.hash || ''))) return null;
    this.ensure();
    const now = Date.now(), at = Number(item.at) || now;
    this.db.prepare(`INSERT INTO media_items
        (chat,hash,first_at,last_at,seen,user,message_id,extension,width,height,bytes,animated,saved,label,description,file_state,updated_at)
        VALUES(?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,'present',?)
        ON CONFLICT(chat,hash) DO UPDATE SET
          first_at=MIN(media_items.first_at,excluded.first_at),last_at=MAX(media_items.last_at,excluded.last_at),
          seen=media_items.seen+1,user=CASE WHEN excluded.user<>'' THEN excluded.user ELSE media_items.user END,
          message_id=CASE WHEN excluded.message_id<>'' THEN excluded.message_id ELSE media_items.message_id END,
          width=CASE WHEN excluded.width>0 THEN excluded.width ELSE media_items.width END,
          height=CASE WHEN excluded.height>0 THEN excluded.height ELSE media_items.height END,
          bytes=CASE WHEN excluded.bytes>0 THEN excluded.bytes ELSE media_items.bytes END,
          animated=MAX(media_items.animated,excluded.animated),saved=MAX(media_items.saved,excluded.saved),
          label=CASE WHEN excluded.label<>'' THEN excluded.label ELSE media_items.label END,
          description=CASE WHEN excluded.description<>'' THEN excluded.description ELSE media_items.description END,
          file_state='present',updated_at=excluded.updated_at`)
      .run(clamp(item.chat, 40), String(item.hash).slice(0, 64), at, at, clamp(item.user, 40), clamp(item.messageId, 60),
        clamp(item.extension, 8), Number(item.width) || 0, Number(item.height) || 0, Number(item.bytes) || 0,
        item.animated ? 1 : 0, item.saved ? 1 : 0, clamp(item.label, 80), clamp(item.description, 240), now);
    return this.get(item.chat, item.hash);
  }
  get(chat, hash) {
    this.ensure();
    return this.db.prepare('SELECT * FROM media_items WHERE chat=? AND hash=?').get(String(chat), String(hash)) || null;
  }

  seed(item) {
    if (!item?.chat || !/^[a-f0-9]{8,64}$/.test(String(item.hash || ''))) return false;
    this.ensure();
    const at = Number(item.at) || Date.now();
    const result = this.db.prepare(`INSERT OR IGNORE INTO media_items
        (chat,hash,first_at,last_at,seen,user,message_id,extension,width,height,bytes,animated,saved,label,description,file_state,updated_at)
        VALUES(?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,'present',?)`)
      .run(clamp(item.chat, 40), String(item.hash).slice(0, 64), at, at, clamp(item.user, 40), clamp(item.messageId, 60),
        clamp(item.extension, 8), Number(item.width) || 0, Number(item.height) || 0, Number(item.bytes) || 0,
        item.animated ? 1 : 0, item.saved ? 1 : 0, clamp(item.label, 80), clamp(item.description, 240), Date.now());
    return result.changes > 0;
  }

  locate(hash, excludeChat = '') {
    this.ensure();
    return this.db.prepare(`SELECT * FROM media_items WHERE hash=? AND file_state='present' AND chat<>?
      ORDER BY saved DESC,last_at DESC LIMIT 1`).get(String(hash), String(excludeChat)) || null;
  }
  patch(chat, hash, fields = {}) {
    this.ensure();
    const allowed = ['saved', 'label', 'description', 'file_state', 'message_id', 'user'];
    const keys = Object.keys(fields).filter(k => allowed.includes(k));
    if (!keys.length) return false;
    const values = keys.map(k => ['saved', 'file_state'].includes(k) ? fields[k] : clamp(fields[k], k === 'description' ? 240 : 80));
    this.db.prepare(`UPDATE media_items SET ${keys.map(k => `${k}=?`).join(',')},updated_at=? WHERE chat=? AND hash=?`)
      .run(...values, Date.now(), String(chat), String(hash));
    return true;
  }
  forget(chat, hash) {
    this.ensure();
    this.db.prepare('DELETE FROM media_items WHERE chat=? AND hash=?').run(String(chat), String(hash));
  }


  search(chats, { query = '', user = '', saved = false, since = 0, limit = 20 } = {}) {
    this.ensure();
    const scope = [...new Set((Array.isArray(chats) ? chats : [chats]).filter(Boolean).map(String))];
    if (!scope.length) return [];
    const where = [`chat IN (${scope.map(() => '?').join(',')})`], args = [...scope];
    const text = String(query || '').trim().slice(0, 80);
    if (text) {
      where.push("(label LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR hash LIKE ? ESCAPE '\\')");
      args.push(like(text), like(text), like(text));
    }
    if (user) { where.push('user=?'); args.push(String(user)); }
    if (saved) where.push('saved=1');
    if (Number(since) > 0) { where.push('last_at>=?'); args.push(Number(since)); }
    return this.db.prepare(`SELECT * FROM media_items WHERE ${where.join(' AND ')}
      ORDER BY last_at DESC LIMIT ?`).all(...args, Math.max(1, Math.min(50, Number(limit) || 20)));
  }

  stats(chats) {
    this.ensure();
    const scope = [...new Set((Array.isArray(chats) ? chats : [chats]).filter(Boolean).map(String))];
    if (!scope.length) return { chats: 0, items: 0, unique: 0, bytes: 0, saved: 0, repeated: 0, pruned: 0 };
    const marks = scope.map(() => '?').join(',');
    const row = this.db.prepare(`SELECT COUNT(*) AS items,COUNT(DISTINCT hash) AS uniq,
        COALESCE(SUM(saved),0) AS saved,COALESCE(SUM(seen-1),0) AS repeated,
        COALESCE(SUM(CASE WHEN file_state='pruned' THEN 1 ELSE 0 END),0) AS pruned
      FROM media_items WHERE chat IN (${marks})`).get(...scope) || {};


    const bytes = this.db.prepare(`SELECT COALESCE(SUM(bytes),0) AS b FROM
        (SELECT hash,MAX(bytes) AS bytes FROM media_items WHERE chat IN (${marks}) GROUP BY hash)`)
      .get(...scope)?.b;
    return { chats: scope.length, items: Number(row.items) || 0, unique: Number(row.uniq) || 0,
      bytes: Number(bytes) || 0, saved: Number(row.saved) || 0,
      repeated: Number(row.repeated) || 0, pruned: Number(row.pruned) || 0 };
  }
}
