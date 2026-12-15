import { createHash } from 'node:crypto';

const hashOf = text => createHash('sha256').update(String(text)).digest('hex').slice(0, 32);
const MAX_ATTEMPTS = 10;
const SEGMENT_CHARS = 700;
const SEGMENT_OVERLAP = 80;
const MAX_SEGMENTS = 6;


export function chunkText(text, size = SEGMENT_CHARS, overlap = SEGMENT_OVERLAP) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  if (!body) return [];
  if (body.length <= size) return [body];
  const chunks = [];
  for (let start = 0; start < body.length; start += size - overlap) {
    chunks.push(body.slice(start, start + size));
    if (start + size >= body.length) break;
  }
  return chunks.slice(0, MAX_SEGMENTS);
}


export function worthEmbedding(text) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  if (body.length < 6) return false;
  if (/^\[(?:图片|表情|语音|视频|文件|动画表情|QQ表情|戳一戳)\]/.test(body)) return false;
  return /[\p{Script=Han}a-zA-Z0-9]/u.test(body);
}


export function worthEmbeddingEvent(text) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  if (!worthEmbedding(body)) return false;
  const meaningful = body.replace(/[@#【】\[\]()（）<>《》「」:：,，.。!！?？~～\-—_…·\s]/g, '');
  return meaningful.length >= 12;
}


export class EmbeddingQueue {
  constructor({ db, client, power, cfg = {}, now = () => Date.now() } = {}) {
    this.db = db; this.client = client; this.power = power; this.cfg = cfg.memory?.embedding || cfg.embedding || {};
    this.now = now; this.ready = false; this.lastState = null; this.lastRunAt = 0; this.lastError = ''; this.lastDevice = null;
    this.batch = Math.max(1, Math.min(32, Number(this.cfg.batch) || 8));
    this.eventLimit = Math.max(0, Number(this.cfg.eventLimit) || 20000);


    this.eventVectorize = this.cfg.eventVectorize || 'important';
  }
  ensure() {
    if (this.ready) return this;
    this.db.exec(`CREATE TABLE IF NOT EXISTS embedding_jobs(
        kind TEXT NOT NULL,chat TEXT NOT NULL,subject_id TEXT NOT NULL,segment INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL,text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',next_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
        PRIMARY KEY(kind,chat,subject_id,segment));
      CREATE INDEX IF NOT EXISTS embedding_jobs_ready ON embedding_jobs(status,next_at,created_at);
      CREATE TABLE IF NOT EXISTS embedding_vectors(
        kind TEXT NOT NULL,chat TEXT NOT NULL,subject_id TEXT NOT NULL,segment INTEGER NOT NULL DEFAULT 0,
        model TEXT NOT NULL,revision TEXT NOT NULL DEFAULT '',dimensions INTEGER NOT NULL,
        content_hash TEXT NOT NULL,vector BLOB NOT NULL,updated_at INTEGER NOT NULL,
        PRIMARY KEY(kind,chat,subject_id,segment));
      CREATE INDEX IF NOT EXISTS embedding_vectors_scope ON embedding_vectors(kind,chat);`);
    this.migrate(); this.ready = true; return this;
  }

  migrate() {
    const columns = table => { try { return this.db.prepare(`PRAGMA table_info(${table})`).all().map(x => x.name); } catch { return []; } };
    const jobs = columns('embedding_jobs');
    if (jobs.length && !jobs.includes('kind')) this.db.exec('DROP TABLE embedding_jobs');
    const legacy = columns('memory_vectors');
    if (legacy.length && legacy.includes('memory_id')) {
      this.db.exec(`INSERT OR IGNORE INTO embedding_vectors(kind,chat,subject_id,segment,model,revision,dimensions,content_hash,vector,updated_at)
          SELECT 'memory',chat,memory_id,0,model,revision,dimensions,content_hash,vector,updated_at FROM memory_vectors;
        DROP TABLE memory_vectors;`);
    }
  }

  enqueue({ kind = 'memory', id, memoryId, chat, text }) {
    this.ensure();
    const subject = String(id || memoryId || '');
    if (!subject) return { queued: false, segments: 0 };
    const scope = String(chat || '');
    const segments = chunkText(text);
    if (!segments.length) return { queued: false, segments: 0, empty: true };
    const at = this.now();
    let queued = 0;
    segments.forEach((segment, index) => {
      const hash = hashOf(segment);
      const existing = this.db.prepare('SELECT content_hash FROM embedding_vectors WHERE kind=? AND chat=? AND subject_id=? AND segment=?')
        .get(String(kind), scope, subject, index);
      if (existing?.content_hash === hash) return;
      this.db.prepare(`INSERT INTO embedding_jobs(kind,chat,subject_id,segment,content_hash,text,status,attempts,last_error,next_at,created_at,updated_at)
          VALUES(?,?,?,?,?,?,'pending',0,'',0,?,?)
          ON CONFLICT(kind,chat,subject_id,segment) DO UPDATE SET content_hash=excluded.content_hash,text=excluded.text,
            status='pending',attempts=0,last_error='',next_at=0,updated_at=excluded.updated_at`)
        .run(String(kind), scope, subject, index, hash, segment, at, at);
      queued++;
    });

    for (const table of ['embedding_jobs', 'embedding_vectors']) {
      this.db.prepare(`DELETE FROM ${table} WHERE kind=? AND chat=? AND subject_id=? AND segment>=?`)
        .run(String(kind), scope, subject, segments.length);
    }
    return { queued: queued > 0, segments: segments.length, hash: hashOf(segments[0]) };
  }

  enqueueMissingMemories(limit = 400) {
    this.ensure();
    const size = Math.max(1, Math.min(5000, Number(limit) || 400));
    const rows = this.db.prepare(`SELECT m.id,m.chat,m.text FROM learned_memories m
        LEFT JOIN embedding_vectors v ON v.kind='memory' AND v.chat=m.chat AND v.subject_id=m.id AND v.segment=0
        WHERE (m.expires=0 OR m.expires>?) AND (v.subject_id IS NULL OR v.updated_at<m.updated_at)
        ORDER BY m.updated_at DESC LIMIT ?`).all(Date.now(), size);
    let queued = 0;
    for (const row of rows) if (this.enqueue({ kind: 'memory', id: row.id, chat: row.chat, text: row.text }).queued) queued++;
    return queued;
  }


  skippedHashes(rows) {
    const lookup = new Map();
    if (!rows.length) return lookup;
    const statement = this.db.prepare(`SELECT content_hash FROM embedding_jobs
        WHERE kind='event' AND chat=? AND subject_id=? AND segment=0 AND status='skipped'`);
    for (const row of rows) {
      try {
        for (const found of statement.all(row.chat, row.id)) lookup.set(`${row.chat}\u0000${row.id}`, found.content_hash);
      } catch {                            }
    }
    return lookup;
  }

  enqueueMissingEvents(limit = 400) {
    this.ensure();
    if (!this.eventLimit) return 0;
    const room = this.eventLimit - (Number(this.db.prepare("SELECT COUNT(*) n FROM embedding_vectors WHERE kind='event'").get()?.n) || 0);
    if (room <= 0) return 0;
    const size = Math.max(1, Math.min(room, Number(limit) || 400));

    const candidates = this.db.prepare(`SELECT e.chat,e.id,e.text FROM chat_events e
        LEFT JOIN embedding_vectors v ON v.kind='event' AND v.chat=e.chat AND v.subject_id=e.id
        WHERE e.role='user' AND v.subject_id IS NULL AND length(trim(e.text))>=6
          AND e.text NOT LIKE '[图片]%' AND e.text NOT LIKE '[表情]%' AND e.text NOT LIKE '[语音]%'
          AND e.text NOT LIKE '[视频]%' AND e.text NOT LIKE '[文件]%' AND e.text NOT LIKE '[动画表情]%'
        ORDER BY e.at DESC LIMIT ?`).all(Math.min(5000, size * 4));
    const decided = this.skippedHashes(candidates);
    const rows = candidates.filter(row => decided.get(`${row.chat}\u0000${row.id}`) !== hashOf(row.text)).slice(0, size);
    let queued = 0, skipped = 0, alreadyDecided = 0;
    if (rows.length < candidates.length) alreadyDecided = candidates.length - rows.length;
    for (const row of rows) {
      const keep = this.eventVectorize === 'all' ? worthEmbedding(row.text)
        : this.eventVectorize === 'important' ? worthEmbeddingEvent(row.text) : false;
      if (!keep) {


        const at = this.now();
        this.db.prepare(`INSERT OR IGNORE INTO embedding_jobs(kind,chat,subject_id,segment,content_hash,text,status,attempts,last_error,next_at,created_at,updated_at)
            VALUES('event',?,?,0,?,'','skipped',0,'',0,?,?)`).run(row.chat, row.id, hashOf(row.text), at, at);
        skipped++;
        continue;
      }
      if (this.enqueue({ kind: 'event', id: row.id, chat: row.chat, text: row.text }).queued) queued++;
    }

    this.lastEventSweep = { queued, skipped, alreadyDecided, examined: candidates.length };
    return queued + skipped;
  }

  cleanup() {
    this.ensure();
    for (const table of ['embedding_jobs', 'embedding_vectors']) {
      this.db.exec(`DELETE FROM ${table} WHERE
        (kind='memory' AND NOT EXISTS(SELECT 1 FROM learned_memories m WHERE m.id=${table}.subject_id))
        OR (kind='event' AND NOT EXISTS(SELECT 1 FROM chat_events e WHERE e.chat=${table}.chat AND e.id=${table}.subject_id))`);
    }
  }
  stats() {
    this.ensure();
    const count = (sql, ...args) => Number(this.db.prepare(sql).get(...args)?.n) || 0;
    return { pending: count("SELECT COUNT(*) n FROM embedding_jobs WHERE status='pending'"),
      failedJobs: count("SELECT COUNT(*) n FROM embedding_jobs WHERE status='failed'"),
      vectors: count('SELECT COUNT(*) n FROM embedding_vectors'),
      vectorsMemory: count("SELECT COUNT(*) n FROM embedding_vectors WHERE kind='memory'"),
      vectorsEvent: count("SELECT COUNT(*) n FROM embedding_vectors WHERE kind='event'"),


      skippedEvents: count("SELECT COUNT(*) n FROM embedding_jobs WHERE kind='event' AND status='skipped'"),
      attempts: count('SELECT COALESCE(SUM(attempts),0) n FROM embedding_jobs'),
      lastRunAt: this.lastRunAt ? new Date(this.lastRunAt).toISOString() : null,
      lastError: this.lastError || null, state: this.lastState, device: this.lastDevice,
      lastEventSweep: this.lastEventSweep || null };
  }
  async tick({ limit, force = false } = {}) {
    this.ensure();
    const state = this.power?.state?.() || 'unknown';
    const previous = this.lastState; this.lastState = state;
    if (state === 'battery' && this.cfg.powerPolicy !== 'always' && !force) {
      return { deferred: 'battery', processed: 0, failed: 0, ...this.stats() };
    }

    const catchUp = previous === 'battery' && state !== 'battery';
    const size = Math.min(32, Math.max(1, Number(limit) || (catchUp ? this.batch * 4 : this.batch)));
    this.enqueueMissingMemories(400); this.enqueueMissingEvents(400); this.cleanup();
    const now = this.now();
    const rows = this.db.prepare(`SELECT kind,chat,subject_id,segment,content_hash,attempts,text FROM embedding_jobs
        WHERE status='pending' AND next_at<=? ORDER BY created_at LIMIT ?`).all(now, size);
    if (!rows.length) {
      this.lastRunAt = now; this.lastError = '';
      return { processed: 0, failed: 0, ...this.stats() };
    }
    let processed = 0, failed = 0;
    try {
      const result = await this.client.embed(rows.map(row => row.text));
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i], vector = result.vectors[i];
        if (!Array.isArray(vector) || !vector.length) throw new Error('EMBEDDING_BAD_VECTOR');
        const buffer = Buffer.from(Float32Array.from(vector).buffer);
        this.db.prepare(`INSERT INTO embedding_vectors(kind,chat,subject_id,segment,model,revision,dimensions,content_hash,vector,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(kind,chat,subject_id,segment) DO UPDATE SET model=excluded.model,revision=excluded.revision,
              dimensions=excluded.dimensions,content_hash=excluded.content_hash,vector=excluded.vector,updated_at=excluded.updated_at`)
          .run(row.kind, row.chat, row.subject_id, row.segment, result.model || this.client.model || '', result.revision || '',
            result.dimensions || vector.length, row.content_hash, buffer, this.now());
        this.db.prepare('DELETE FROM embedding_jobs WHERE kind=? AND chat=? AND subject_id=? AND segment=?')
          .run(row.kind, row.chat, row.subject_id, row.segment);
        this.lastDevice = result.device || null;
        processed++;
      }
      this.lastError = '';
    } catch (error) {
      this.lastError = error.message || 'EMBEDDING_FAILED';
      for (const row of rows) {
        const attempts = Number(row.attempts) + 1;
        const backoff = Math.min(3600000, 30000 * Math.pow(2, Math.min(attempts, 7)));
        this.db.prepare(`UPDATE embedding_jobs SET attempts=?,status=?,last_error=?,next_at=?,updated_at=?
            WHERE kind=? AND chat=? AND subject_id=? AND segment=?`)
          .run(attempts, attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', this.lastError, this.now() + backoff, this.now(),
            row.kind, row.chat, row.subject_id, row.segment);
        failed++;
      }
    }
    this.lastRunAt = this.now();
    return { processed, failed, catchUp, ...this.stats() };
  }
}
