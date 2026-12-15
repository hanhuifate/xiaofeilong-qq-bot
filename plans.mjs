


import { beijingMsOfDay } from './outreach.mjs';


export const INTENT_KINDS = {

  video: { needsPower: true, label: '做视频' },
  bili: { needsPower: true, label: '刷视频' },

  talk: { needsPower: false, label: '说句话' },
  think: { needsPower: false, label: '想点事' },
  other: { needsPower: false, label: '别的' }
};

export const INTENT_STATES = ['held', 'planned', 'fired', 'done', 'dropped'];


export function needsPower(kind) {
  const k = INTENT_KINDS[String(kind || '')];
  return k ? k.needsPower : true;
}


export const INTENT_MAX_CHARS = 200;


export const INTENT_MAX_AHEAD_MS = 14 * 24 * 3600_000;


export const INTENT_GRACE_MS = 10 * 60_000;


export function assessIntent({ text = '', kind = 'other', dueAt = 0, now = Date.now() } = {}) {
  const body = String(text || '').trim();
  if (!body) return { ok: false, code: 'INTENT_TEXT_REQUIRED' };
  if (body.length > INTENT_MAX_CHARS) return { ok: false, code: 'INTENT_TEXT_TOO_LONG' };
  const k = String(kind || 'other');
  if (!INTENT_KINDS[k]) return { ok: false, code: 'INTENT_KIND_INVALID' };
  const due = Number(dueAt) || 0;
  if (due) {
    if (due <= now) return { ok: false, code: 'INTENT_TIME_PAST' };
    if (due - now > INTENT_MAX_AHEAD_MS) return { ok: false, code: 'INTENT_TIME_TOO_FAR' };
  }
  return { ok: true, text: body, kind: k, dueAt: due };
}


export function shouldFire({ state = '', dueAt = 0, now = Date.now(), graceMs = INTENT_GRACE_MS } = {}) {
  if (state !== 'planned') return { ok: false, code: 'INTENT_NOT_PLANNED' };
  const due = Number(dueAt) || 0;
  if (!due) return { ok: false, code: 'INTENT_NO_TIME' };
  if (now < due) return { ok: false, code: 'INTENT_NOT_YET' };
  if (now - due > Number(graceMs)) return { ok: false, code: 'INTENT_MISSED' };
  return { ok: true };
}


export function historicWindows(samples = [], { topN = 3 } = {}) {
  const counts = new Map();
  let valid = 0;
  for (const raw of samples) {
    const at = Number(raw);
    if (!Number.isFinite(at) || at <= 0) continue;
    const hour = Number(new Intl.DateTimeFormat('en-GB',
      { timeZone: 'Asia/Shanghai', hour: '2-digit', hourCycle: 'h23' }).format(new Date(at)));
    if (!Number.isFinite(hour)) continue;
    counts.set(hour, (counts.get(hour) || 0) + 1);
    valid++;
  }
  const hours = [...counts.entries()]
    .map(([hour, count]) => ({ hour, count }))
    .sort((a, b) => b.count - a.count || a.hour - b.hour);
  return {
    samples: valid,
    hours,
    best: hours.slice(0, Math.max(1, Number(topN) || 3)).map(x => x.hour)
  };
}


export function nextBeijingTime(hhmm, now = Date.now()) {
  const m = /^(\d{1,2})[:：](\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return 0;
  const hour = Number(m[1]), minute = Number(m[2]);
  if (!(hour >= 0 && hour < 24) || !(minute >= 0 && minute < 60)) return 0;

  const msOfDay = beijingMsOfDay(now);
  const midnight = now - msOfDay;
  let at = midnight + (hour * 3600 + minute * 60) * 1000;
  if (at <= now) at += 86400_000;
  return at;
}


export function selfTiming(db, { now = Date.now(), days = 30, topN = 3 } = {}) {
  const since = Number(now) - Math.max(1, Number(days) || 30) * 86400_000;
  const pick = (sql, ...args) => {
    try { return db.prepare(sql).all(...args).map(r => Number(r.at)).filter(x => Number.isFinite(x) && x > 0); }
    catch { return []; }
  };
  const video = pick('SELECT created_at at FROM studio_jobs WHERE created_at>? ORDER BY created_at DESC LIMIT 200', since);
  const watched = pick('SELECT watched_at at FROM video_sessions WHERE watched_at>? ORDER BY watched_at DESC LIMIT 500', since);
  const talk = pick('SELECT at FROM outreach_messages WHERE at>? ORDER BY at DESC LIMIT 200', since);
  const all = [...video, ...watched, ...talk];
  const windows = historicWindows(all, { topN });
  return {
    samples: windows.samples,
    hours: windows.hours,
    best: windows.best,
    detail: { video: video.length, watched: watched.length, talk: talk.length },


    enough: windows.samples >= 5
  };
}


export class SelfIntentLedger {
  constructor({ db, now = () => Date.now() } = {}) {
    this.db = db; this.now = now; this.ready = false;
  }
  ensure() {
    if (this.ready || !this.db) return this;
    this.db.exec(`CREATE TABLE IF NOT EXISTS self_intents(
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'other',
        text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'held',
        dueAt INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '', firedAt INTEGER NOT NULL DEFAULT 0,
        raisedAt INTEGER NOT NULL DEFAULT 0, expiresAt INTEGER NOT NULL DEFAULT 0);`);
    this.db.exec('CREATE INDEX IF NOT EXISTS self_intents_state ON self_intents(state, dueAt);');
    this.ready = true; return this;
  }

  migrate() {
    this.ensure();
    if (!this.db) return this;
    const add = (column, ddl) => {
      try {
        const cols = this.db.prepare("SELECT name FROM pragma_table_info('self_intents')").all();
        if (!cols.some(c => c.name === column)) this.db.exec(`ALTER TABLE self_intents ADD COLUMN ${ddl}`);
      } catch {               }
    };
    add('raisedAt', 'raisedAt INTEGER NOT NULL DEFAULT 0');
    add('expiresAt', 'expiresAt INTEGER NOT NULL DEFAULT 0');
    return this;
  }
  add({ id, text = '', kind = 'other', state = 'held', dueAt = 0, source = '', reason = '', expiresAt = 0, at } = {}) {
    this.ensure();
    if (!this.db) return null;
    const body = String(text || '').trim();
    if (!body) return null;
    const when = Number(at) || this.now();
    const key = String(id || `i-${when}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      this.db.prepare(`INSERT INTO self_intents(id,at,kind,text,state,dueAt,source,reason,firedAt,raisedAt,expiresAt)
          VALUES(?,?,?,?,?,?,?,?,0,0,?)
          ON CONFLICT(id) DO NOTHING`)
        .run(key, when, String(kind), body.slice(0, INTENT_MAX_CHARS), String(state),
          Number(dueAt) || 0, String(source).slice(0, 40), String(reason).slice(0, 60), Number(expiresAt) || 0);
    } catch { return null; }
    return key;
  }


  hold({ text = '', kind = 'other', reason = '', source = '', expiresAt = 0, at } = {}) {
    this.ensure();
    if (!this.db) return null;
    const body = String(text || '').trim().slice(0, INTENT_MAX_CHARS);
    if (!body) return null;
    try {
      const dup = this.db.prepare(`SELECT id FROM self_intents
          WHERE state='held' AND kind=? AND text=? LIMIT 1`).get(String(kind), body);
      if (dup) return null;
    } catch {                }
    return this.add({ text: body, kind, state: 'held', reason, source, expiresAt, at });
  }

  list({ state = '', limit = 10, now = this.now() } = {}) {
    this.ensure();
    if (!this.db) return [];
    try {
      const n = Math.max(1, Math.min(50, Number(limit) || 10));


      const order = String(state) === 'planned' ? 'dueAt ASC, at DESC' : 'at DESC';

      if (state) {
        return this.db.prepare(`SELECT * FROM self_intents WHERE state=? AND (expiresAt=0 OR expiresAt>?)
            ORDER BY ${order} LIMIT ?`).all(String(state), Number(now), n);
      }
      return this.db.prepare(`SELECT * FROM self_intents WHERE (expiresAt=0 OR expiresAt>?)
          ORDER BY ${order} LIMIT ?`).all(Number(now), n);
    } catch { return []; }
  }

  get(id = '') {
    this.ensure();
    if (!this.db) return null;
    try {
      return this.db.prepare('SELECT * FROM self_intents WHERE id=?').get(String(id)) || null;
    } catch { return null; }
  }

  due({ now = this.now(), limit = 1 } = {}) {
    this.ensure();
    if (!this.db) return [];
    try {
      return this.db.prepare(`SELECT * FROM self_intents
          WHERE state='planned' AND dueAt>0 AND dueAt<=? AND (expiresAt=0 OR expiresAt>?)
          ORDER BY dueAt ASC LIMIT ?`).all(Number(now), Number(now), Math.max(1, Number(limit) || 1));
    } catch { return []; }
  }

  held({ limit = 5, now = this.now() } = {}) {
    this.ensure();
    if (!this.db) return [];
    try {
      return this.db.prepare(`SELECT * FROM self_intents
          WHERE state='held' AND (expiresAt=0 OR expiresAt>?)
          ORDER BY at ASC LIMIT ?`).all(Number(now), Math.max(1, Math.min(50, Number(limit) || 5)));
    } catch { return []; }
  }
  setState(id, state, { reason = '', dueAt, firedAt, raisedAt } = {}) {
    this.ensure();
    if (!this.db) return;
    if (!INTENT_STATES.includes(String(state))) return;
    try {
      const sets = ['state=?']; const vals = [String(state)];
      if (reason !== undefined && reason !== '') { sets.push('reason=?'); vals.push(String(reason).slice(0, 60)); }
      if (dueAt !== undefined) { sets.push('dueAt=?'); vals.push(Number(dueAt) || 0); }
      if (firedAt !== undefined) { sets.push('firedAt=?'); vals.push(Number(firedAt) || 0); }
      if (raisedAt !== undefined) { sets.push('raisedAt=?'); vals.push(Number(raisedAt) || 0); }
      vals.push(String(id));
      this.db.prepare(`UPDATE self_intents SET ${sets.join(',')} WHERE id=?`).run(...vals);
    } catch {              }
  }


  markRaised(ids = [], at = this.now()) {
    this.ensure();
    if (!this.db) return;
    for (const id of ids) {
      try {
        this.db.prepare('UPDATE self_intents SET raisedAt=? WHERE id=?')
          .run(Number(at) || this.now(), String(id));
      } catch {              }
    }
  }


  compact({ days = 7, now = this.now(), maxChars = INTENT_MAX_CHARS } = {}) {
    this.ensure();
    if (!this.db) return null;
    const cutoff = Number(now) - Math.max(1, Number(days) || 7) * 86400_000;
    let rows = [];
    try {
      rows = this.db.prepare(`SELECT * FROM self_intents WHERE state='held' AND at<?
          ORDER BY at ASC`).all(cutoff);
    } catch { return null; }
    if (rows.length < 2) return null;
    const lines = rows.map(r => `${String(r.text).replace(/\s+/g, ' ').slice(0, 40)}`).join('；');
    const text = `早些时候想做的几件事：${lines}`.slice(0, maxChars);
    const key = this.add({ text, kind: 'other', state: 'held', source: 'compact', reason: 'compacted' });
    if (!key) return null;
    for (const r of rows) this.setState(r.id, 'dropped', { reason: `compacted:${key}` });
    return { id: key, merged: rows.length, text };
  }

  briefing({ now = this.now(), heldLimit = 5, plannedLimit = 5 } = {}) {
    const fmt = ms => new Date(Number(ms)).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(5, 16);
    const held = this.held({ limit: heldLimit, now });
    const planned = this.list({ state: 'planned', limit: plannedLimit, now });
    const lines = [];
    for (const r of held) {
      lines.push(`- 记在心里的：${r.text}${r.reason === 'AUTONOMY_ON_BATTERY' ? '（当时没插电）' : ''}`);
    }
    for (const r of planned) {
      lines.push(`- 定在 ${fmt(r.dueAt)} 的：${r.text}`);
    }
    return { held, planned, text: lines.join('\n') };
  }
  stats({ now = this.now() } = {}) {
    this.ensure();
    const c = (sql, ...a) => { try { return Number(this.db.prepare(sql).get(...a)?.n) || 0; } catch { return 0; } };
    return {
      held: c("SELECT COUNT(*) n FROM self_intents WHERE state='held'"),
      planned: c("SELECT COUNT(*) n FROM self_intents WHERE state='planned'"),
      fired: c("SELECT COUNT(*) n FROM self_intents WHERE state='fired'"),
      done: c("SELECT COUNT(*) n FROM self_intents WHERE state='done'"),
      dropped: c("SELECT COUNT(*) n FROM self_intents WHERE state='dropped'"),
      total: c('SELECT COUNT(*) n FROM self_intents'),
      nextAt: (() => {
        try {
          return Number(this.db.prepare("SELECT MIN(dueAt) m FROM self_intents WHERE state='planned' AND dueAt>?")
            .get(Number(now))?.m) || 0;
        } catch { return 0; }
      })()
    };
  }
}
