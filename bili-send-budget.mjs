import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';


export const SEND_DAILY_LIMIT = 32;

export const TOP_LEVEL_DAILY_LIMIT = 32;
export const REPLY_KINDS = new Set(['comment_reply', 'dm']);
export const SEND_SPACING_MS = 120 * 1000;
export const FAILURE_BACKOFF_MS = 60 * 1000;
export const FAILURE_BACKOFF_MAX_MS = 30 * 60 * 1000;

const hashOf = text => createHash('sha256').update(String(text || '')).digest('hex').slice(0, 32);


export const textHash = hashOf;


export function classify({ kind = '', root = '', parent = '', fromInbox = false, notificationId = '' } = {}) {
  const name = String(kind || '').trim();
  if (name === 'dm') return 'dm';
  const hasRoot = /^\d+$/.test(String(root || '')) && String(root) !== '0';
  const hasParent = /^\d+$/.test(String(parent || '')) && String(parent) !== '0';

  if (name === 'comment' && !hasRoot && !hasParent && !fromInbox && !String(notificationId || '').trim()) {
    return 'comment';
  }
  if (name === 'comment') return 'comment_reply';
  return name;
}


export function beijingDayStart(ms = Date.now()) {
  const shifted = ms + 8 * 3600000;
  return Math.floor(shifted / 86400000) * 86400000 - 8 * 3600000;
}

export function beijingDayKey(ms = Date.now()) {
  return new Date(beijingDayStart(ms) + 8 * 3600000).toISOString().slice(0, 10);
}

export class BiliSendBudget {
  constructor({ db, now = Date.now, limit = SEND_DAILY_LIMIT, spacingMs = SEND_SPACING_MS,
    topLevelLimit = TOP_LEVEL_DAILY_LIMIT } = {}) {
    if (!db) throw Error('BILI_BUDGET_DB_REQUIRED');
    this.db = db;
    this.now = now;
    this.limit = Number(limit) || SEND_DAILY_LIMIT;
    this.spacingMs = Number(spacingMs) || SEND_SPACING_MS;
    this.topLevelLimit = Number(topLevelLimit) || TOP_LEVEL_DAILY_LIMIT;
    this.ensure();
  }

  ensure() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bili_send_budget(
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        text_hash TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL,
        reserved_at INTEGER NOT NULL,
        sent_at INTEGER DEFAULT 0,
        finished_at INTEGER DEFAULT 0,
        attempt INTEGER NOT NULL DEFAULT 1,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        receipt TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS bili_send_budget_state ON bili_send_budget(state, sent_at DESC);
      CREATE INDEX IF NOT EXISTS bili_send_budget_target ON bili_send_budget(kind, target, reserved_at DESC);
    `);
    return this;
  }


  #occupying() {
    return this.db.prepare(`SELECT * FROM bili_send_budget
      WHERE state IN ('sent','unknown','reserved') AND kind IN ('comment_reply','dm')
      ORDER BY reserved_at DESC`).all();
  }

  #windowBlock(now) {

    const rows = this.#occupying();
    const last = rows[0];
    if (!last) return null;
    const at = Number(last.sent_at || last.reserved_at) || 0;
    const wait = this.spacingMs - (now - at);
    return wait > 0 ? { waitMs: wait, kind: last.kind, target: last.target, state: last.state } : null;
  }

  #dailyBlock(now) {
    const dayStart = beijingDayStart(now);
    const rows = this.db.prepare(`SELECT COUNT(*) n FROM bili_send_budget
      WHERE state IN ('sent','unknown') AND kind IN ('comment_reply','dm')
        AND COALESCE(NULLIF(sent_at,0),reserved_at)>=?`).get(dayStart);
    const used = Number(rows?.n) || 0;
    return used >= this.limit ? { used, limit: this.limit } : null;
  }

  #topLevelBlock(now) {
    const dayStart = beijingDayStart(now);
    const rows = this.db.prepare(`SELECT COUNT(*) n FROM bili_send_budget
      WHERE state IN ('sent','unknown') AND kind='comment'
        AND COALESCE(NULLIF(sent_at,0),reserved_at)>=?`).get(dayStart);
    const used = Number(rows?.n) || 0;
    return used >= this.topLevelLimit ? { used, limit: this.topLevelLimit } : null;
  }

  #failureBlock(kind, target, now) {
    const last = this.db.prepare(`SELECT * FROM bili_send_budget WHERE kind=? AND target=? AND state='failed'
      ORDER BY finished_at DESC LIMIT 1`).get(String(kind), String(target));
    if (!last) return null;
    const wait = Number(last.next_attempt_at) - now;
    return wait > 0 ? { waitMs: wait, attempts: Number(last.attempt) || 1, error: String(last.error || '').slice(0, 80) } : null;
  }


  reserve({ kind, target, text = '', source = '', root = '', parent = '', fromInbox = false, notificationId = '' } = {}) {

    const name = classify({ kind, root, parent, fromInbox, notificationId });
    const dest = String(target || '').trim();
    if (!name || !dest) throw Error('BILI_SEND_TARGET_INVALID');
    const now = this.now();
    this.ensure();
    const id = 'sb_' + hashOf([name, dest, text, now, Math.random()].join('|')) + '_' + now.toString(36);
    const textHash = hashOf(text);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!REPLY_KINDS.has(name)) {

        const top = this.#topLevelBlock(now);
        if (top) {
          this.db.exec('ROLLBACK');
          return {
            ok: false, code: 'TOP_LEVEL_DAILY_LIMIT', used: top.used, limit: top.limit,
            message: `今天她已经发了 ${top.used} 条顶层评论（保护线 ${top.limit}），先别继续刷屏了。`
          };
        }
        const priorTop = Number(this.db.prepare(`SELECT COALESCE(MAX(attempt),0) n FROM bili_send_budget
          WHERE kind=? AND target=? AND state='failed'`).get(name, dest)?.n) || 0;
        this.db.prepare(`INSERT INTO bili_send_budget(id,kind,target,text_hash,source,state,reserved_at,attempt)
          VALUES(?,?,?,?,?,'reserved',?,?)`).run(id, name, dest, textHash, String(source || ''), now, priorTop + 1);
        this.db.exec('COMMIT');
        return { ok: true, pool: 'top_level', reservation: { id, kind: name, target: dest, reservedAt: now } };
      }
      const window = this.#windowBlock(now);
      if (window) {
        this.db.exec('ROLLBACK');
        return {
          ok: false, code: 'SEND_RATE_LIMIT', retryInSeconds: Math.ceil(window.waitMs / 1000),
          nextAt: now + window.waitMs,
          message: `距离上一条发出还不到 ${Math.ceil(this.spacingMs / 1000)} 秒，先等等（上一条：${window.kind} ${window.target}）。`
        };
      }
      const daily = this.#dailyBlock(now);
      if (daily) {
        this.db.exec('ROLLBACK');
        return {
          ok: false, code: 'SEND_DAILY_LIMIT', used: daily.used, limit: daily.limit, nextAt: beijingDayStart(now) + 86400000,
          message: `今天已经发出 ${daily.used} 条（上限 ${daily.limit}，评论回复和私信也算同一份）。留到明天再判断要不要发，不用答应对方"稍后一定回"。`
        };
      }
      const failure = this.#failureBlock(name, dest, now);
      if (failure) {
        this.db.exec('ROLLBACK');
        return {
          ok: false, code: 'SEND_BACKOFF', retryInSeconds: Math.ceil(failure.waitMs / 1000),
          message: `刚才这条发送失败（${failure.error}），先退避 ${Math.ceil(failure.waitMs / 1000)} 秒再说。`
        };
      }

      const duplicate = this.db.prepare(`SELECT id,state FROM bili_send_budget
        WHERE kind=? AND target=? AND text_hash=? AND reserved_at>? AND state<>'failed' LIMIT 1`)
        .get(name, dest, textHash, now - 600000);
      if (duplicate) {
        this.db.exec('ROLLBACK');
        return { ok: false, code: 'SEND_DUPLICATE', message: '这句话刚发过（或还在等结果），没有重复发。' };
      }

      const prior = Number(this.db.prepare(`SELECT COALESCE(MAX(attempt),0) n FROM bili_send_budget
        WHERE kind=? AND target=? AND state='failed'`).get(name, dest)?.n) || 0;
      this.db.prepare(`INSERT INTO bili_send_budget(id,kind,target,text_hash,source,state,reserved_at,attempt)
        VALUES(?,?,?,?,?,'reserved',?,?)`).run(id, name, dest, textHash, String(source || ''), now, prior + 1);
      this.db.exec('COMMIT');
      return { ok: true, pool: 'reply', reservation: { id, kind: name, target: dest, reservedAt: now } };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  #finish(id, state, { receipt = '', error = '', sentAt = 0 } = {}) {
    const now = this.now();
    const attempts = Number(this.db.prepare('SELECT attempt FROM bili_send_budget WHERE id=?').get(String(id))?.attempt) || 1;

    const backoff = Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_MS * 2 ** Math.min(Math.max(0, attempts - 1), 8));
    this.db.prepare(`UPDATE bili_send_budget SET state=?, sent_at=?, finished_at=?, receipt=?, error=?,
        next_attempt_at=? WHERE id=?`)
      .run(state, sentAt, now, String(receipt).slice(0, 200), String(error).slice(0, 200), state === 'failed' ? now + backoff : 0, String(id));
    return { id, state, error, nextAttemptAt: state === 'failed' ? now + backoff : 0 };
  }

  markSent(id, receipt = '') {
    return this.#finish(id, 'sent', { receipt, sentAt: this.now() });
  }


  markFailed(id, error = '') {
    return this.#finish(id, 'failed', { error });
  }


  markUnknown(id, note = 'B站没有回执，结果未知') {
    return this.#finish(id, 'unknown', { error: note });
  }

  release(id, reason = 'cancelled') {
    return this.#finish(id, 'released', { error: reason });
  }


  resolveUnknown(id, { confirmed, receipt = '', error = '' } = {}) {
    const row = this.db.prepare("SELECT * FROM bili_send_budget WHERE id=? AND state='unknown'").get(String(id));
    if (!row) return null;
    return confirmed
      ? this.#finish(id, 'sent', { receipt: receipt || row.receipt, sentAt: Number(row.sent_at) || Number(row.reserved_at) })
      : this.#finish(id, 'failed', { error: error || '核实后确认没有发出去' });
  }


  pendingUnknown({ limit = 20 } = {}) {
    return this.db.prepare(`SELECT id,kind,target,source,state,reserved_at,sent_at,receipt,error
      FROM bili_send_budget WHERE state='unknown' ORDER BY reserved_at DESC LIMIT ?`)
      .all(Math.max(1, Math.min(50, Number(limit) || 20)))
      .map(row => ({
        id: row.id,
        kind: row.kind,
        target: row.target,
        source: row.source,
        reservedAt: Number(row.reserved_at),

        error: String(row.error || '').slice(0, 120)
      }));
  }

  status() {
    const now = this.now();
    const dayStart = beijingDayStart(now);
    const one = (sql, ...args) => Number(this.db.prepare(sql).get(...args)?.n) || 0;
    const used = one(`SELECT COUNT(*) n FROM bili_send_budget
      WHERE state IN ('sent','unknown') AND kind IN ('comment_reply','dm')
        AND COALESCE(NULLIF(sent_at,0),reserved_at)>=?`, dayStart);
    const topLevel = one(`SELECT COUNT(*) n FROM bili_send_budget
      WHERE state IN ('sent','unknown') AND kind='comment'
        AND COALESCE(NULLIF(sent_at,0),reserved_at)>=?`, dayStart);
    const window = this.#windowBlock(now);
    const last = this.db.prepare(`SELECT kind,target,state,reserved_at,sent_at,error FROM bili_send_budget
      WHERE state IN ('sent','unknown','failed') ORDER BY reserved_at DESC LIMIT 1`).get();
    return {
      day: beijingDayKey(now),

      usedToday: used, limit: this.limit, remaining: Math.max(0, this.limit - used),

      topLevelToday: topLevel, topLevelLimit: this.topLevelLimit,
      pool: 'reply',
      reserved: one("SELECT COUNT(*) n FROM bili_send_budget WHERE state='reserved'"),
      unknown: one("SELECT COUNT(*) n FROM bili_send_budget WHERE state='unknown'"),
      spacingSeconds: Math.round(this.spacingMs / 1000),
      nextAllowedAt: window ? now + window.waitMs : now,
      retryInMinutes: window ? Math.ceil(window.waitMs / 60000) : 0,
      last: last ? { kind: last.kind, target: last.target, state: last.state,
        at: Number(last.sent_at || last.reserved_at), error: String(last.error || '').slice(0, 80) } : null
    };
  }


  recent(limit = 20) {
    return this.db.prepare(`SELECT * FROM bili_send_budget ORDER BY reserved_at DESC LIMIT ?`)
      .all(Math.max(1, Math.min(100, Number(limit) || 20)))
      .map(row => ({
        id: row.id, kind: row.kind, target: row.target, source: row.source, state: row.state,
        reservedAt: Number(row.reserved_at), sentAt: Number(row.sent_at) || 0,
        receipt: row.receipt, error: row.error, attempt: Number(row.attempt)
      }));
  }
}

export default BiliSendBudget;
