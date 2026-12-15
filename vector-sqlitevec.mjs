import fs from 'node:fs';


const DEFAULT_EXTENSION = "./runtime/optional/DafeilongVoice/sqlite-vec/vec0.dll";
const TABLE = 'vec_items';

function asBuffer(vector) {
  if (Buffer.isBuffer(vector)) return vector;
  if (vector instanceof Float32Array) return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
  if (Array.isArray(vector)) return Buffer.from(Float32Array.from(vector).buffer);
  if (ArrayBuffer.isView(vector)) return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
  return null;
}

export class SqliteVecIndex {
  constructor({ db, cfg = {} } = {}) {
    this.db = db;
    const opts = cfg.memory?.vector?.sqlitevec || {};
    this.extensionPath = opts.extensionPath || DEFAULT_EXTENSION;
    this.dimensions = Math.max(1, Number(opts.dimensions) || 1024);
    this.loaded = false;
    this.loadError = '';
    this._warmed = false;
  }


  load() {
    if (this.loaded) return true;
    if (!this.db) return false;
    if (!this.extensionPath || !fs.existsSync(this.extensionPath)) {
      this.loadError = 'extension-not-found'; this.loaded = false; return false;
    }
    try {
      this.db.loadExtension(this.extensionPath);
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${TABLE} USING vec0(embedding float[${this.dimensions}] distance_metric=cosine);`);
      this.loaded = true; this.loadError = '';
      return true;
    } catch (error) {
      this.loadError = error?.message || 'extension-load-failed'; this.loaded = false; return false;
    }
  }


  warm() {
    if (this._warmed) return this.loaded;
    this._warmed = true;
    if (!this.load()) return false;
    try { this.sync(); } catch {                                                   }
    return this.loaded;
  }

  get ready() { return this.warm(); }

  status() {
    return { backend: 'sqlitevec', ready: this.loaded, extensionPath: this.extensionPath,
      error: this.loadError || null, count: this.count(), dimensions: this.dimensions };
  }

  count() {
    if (!this.loaded) return 0;
    try { return Number(this.db.prepare(`SELECT COUNT(*) n FROM ${TABLE}`).get()?.n) || 0; } catch { return 0; }
  }


  rebuild() {
    if (!this.load()) return 0;
    try {
      this.db.exec(`DROP TABLE IF EXISTS ${TABLE};`);
      this.db.exec(`CREATE VIRTUAL TABLE ${TABLE} USING vec0(embedding float[${this.dimensions}] distance_metric=cosine);`);
      const result = this.db.prepare(`INSERT INTO ${TABLE}(rowid, embedding) SELECT rowid, vector FROM embedding_vectors`).run();
      this.#advanceWatermark();
      return Number(result.changes) || 0;
    } catch (error) {
      this.loadError = error?.message || 'rebuild-failed'; return 0;
    }
  }

  #advanceWatermark() {
    const maxWm = Number(this.db.prepare('SELECT MAX(updated_at) m FROM embedding_vectors').get()?.m) || 0;
    this.db.prepare("INSERT INTO bot_meta(key,value) VALUES('vec_sync_watermark',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(maxWm));
  }


  sync() {
    if (!this.load()) return { synced: 0, orphans: 0, skipped: 0 };
    const wmKey = 'vec_sync_watermark';
    let inTransaction = false;
    try {
      const watermark = Number(this.db.prepare('SELECT value FROM bot_meta WHERE key=?').get(wmKey)?.value) || 0;
      const changed = this.db.prepare('SELECT rowid, vector FROM embedding_vectors WHERE updated_at > ?').all(watermark);
      let synced = 0, skipped = 0;
      if (changed.length) {
        const del = this.db.prepare(`DELETE FROM ${TABLE} WHERE rowid = ?`);
        const ins = this.db.prepare(`INSERT INTO ${TABLE}(rowid, embedding) VALUES (?, ?)`);
        this.db.exec('BEGIN');
        inTransaction = true;


        changed.forEach((row, index) => {
          const id = typeof row.rowid === 'bigint' ? row.rowid : BigInt(row.rowid);
          const point = `vec_row_${index}`;
          this.db.exec(`SAVEPOINT ${point}`);
          try {
            del.run(id); ins.run(id, row.vector); synced++;
            this.db.exec(`RELEASE ${point}`);
          } catch (error) {
            this.db.exec(`ROLLBACK TO ${point}`); this.db.exec(`RELEASE ${point}`);
            skipped++; this.loadError = error?.message || 'sync-row-failed';
          }
        });
        this.db.exec('COMMIT');
        inTransaction = false;
      }
      const orphans = Number(this.db.prepare(`DELETE FROM ${TABLE} WHERE rowid NOT IN (SELECT rowid FROM embedding_vectors)`).run().changes) || 0;
      this.#advanceWatermark();
      return { synced, orphans, skipped };
    } catch (error) {


      if (inTransaction) { try { this.db.exec('ROLLBACK'); } catch {                           } }
      this.loadError = error?.message || 'sync-failed'; return { synced: 0, orphans: 0, skipped: 0 };
    }
  }


  nearest(vector, { kind, chats = null, limit = 60, minSimilarity = 0 } = {}) {
    if (!this.warm() || !kind) return [];
    const query = asBuffer(vector);
    if (!query?.length) return [];
    const scope = ['kind = ?']; const params = [String(kind)];
    if (Array.isArray(chats)) {
      if (!chats.length) return [];
      scope.push(`chat IN (${chats.map(() => '?').join(',')})`); params.push(...chats.map(String));
    }
    const limitN = Math.max(1, Math.min(500, Number(limit) || 60));
    try {
      const rows = this.db.prepare(`SELECT k.rowid, k.distance, ev.chat, ev.subject_id
          FROM (SELECT rowid, distance FROM ${TABLE}
                WHERE embedding MATCH ? AND rowid IN (SELECT rowid FROM embedding_vectors WHERE ${scope.join(' AND ')})
                ORDER BY distance LIMIT ?) k
          JOIN embedding_vectors ev ON ev.rowid = k.rowid`)
        .all(query, ...params, limitN);
      const out = [];
      for (const row of rows) {
        const similarity = 1 - Number(row.distance);
        if (similarity < minSimilarity) continue;
        out.push({ chat: row.chat, id: row.subject_id, similarity });
      }
      return out;
    } catch (error) {
      this.loadError = error?.message || 'knn-failed'; return [];
    }
  }
}

export { DEFAULT_EXTENSION as sqliteVecDefaultPath };
