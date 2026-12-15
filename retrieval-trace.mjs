


import { randomUUID } from 'node:crypto';

const TABLE = `CREATE TABLE IF NOT EXISTS retrieval_trace(
  id TEXT PRIMARY KEY, at INTEGER NOT NULL, chat TEXT NOT NULL, tool TEXT NOT NULL,
  strategy TEXT NOT NULL, candidates INTEGER NOT NULL, filtered INTEGER NOT NULL,
  hit INTEGER NOT NULL, duration_ms INTEGER NOT NULL, evidence TEXT NOT NULL,
  budget_left INTEGER NOT NULL, reason TEXT NOT NULL)`;
const INDEX = `CREATE INDEX IF NOT EXISTS retrieval_trace_recent ON retrieval_trace(at)`;

export class RetrievalTrace {
  constructor(db, { now = Date.now, maxRows = 2000 } = {}) {
    this.db = db;
    this.now = now;
    this.maxRows = maxRows;
    this.detached = false;
  }


  detach() { this.detached = true; this.db = null; }

  #ensure() {
    if (this.detached || !this.db) return false;
    try {
      this.db.exec(TABLE);
      this.db.exec(INDEX);
      return true;
    } catch { return false; }
  }


  record({ tool, strategy, candidates = 0, filtered = 0, hit = false, durationMs = 0, evidence = [], budgetLeft = -1, reason = '' } = {}) {
    if (!this.#ensure()) return;
    try {
      this.db.prepare(`INSERT INTO retrieval_trace VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(randomUUID(), this.now(), '', String(tool || '').slice(0, 32),
          String(strategy || '').slice(0, 40), Number(candidates) || 0, Number(filtered) || 0,
          hit ? 1 : 0, Math.max(0, Number(durationMs) || 0),
          String(Array.isArray(evidence) ? evidence.slice(0, 12).join(',') : '').slice(0, 400),
          Number.isFinite(Number(budgetLeft)) ? Number(budgetLeft) : -1,
          String(reason || '').slice(0, 120));
      this.#prune();
    } catch {                            }
  }

  #prune() {
    try {
      const row = this.db.prepare('SELECT COUNT(*) n FROM retrieval_trace').get();
      if (Number(row?.n) > this.maxRows) {
        const keep = this.db.prepare('SELECT at FROM retrieval_trace ORDER BY at DESC LIMIT 1 OFFSET ?').get(this.maxRows);
        if (keep) this.db.prepare('DELETE FROM retrieval_trace WHERE at<?').run(keep.at);
      }
    } catch {              }
  }


  recent(limit = 20) {
    try {
      this.#ensure();
      return this.db.prepare('SELECT * FROM retrieval_trace ORDER BY at DESC LIMIT ?')
        .all(Math.max(1, Math.min(100, Number(limit) || 20)));
    } catch { return []; }
  }


  stats() {
    try {
      this.#ensure();
      const row = this.db.prepare(
        'SELECT COUNT(*) n, SUM(hit) hit, SUM(candidates) cand, SUM(duration_ms) ms FROM retrieval_trace').get();
      return { traces: Number(row.n) || 0, hits: Number(row.hit) || 0, candidates: Number(row.cand) || 0, totalMs: Number(row.ms) || 0 };
    } catch { return { traces: 0, hits: 0, candidates: 0, totalMs: 0 }; }
  }
}
