


import { pathToFileURL } from 'node:url';


export const OUTREACH_DEFAULTS = {
  enabled: false,
  maxPerHour: 2,
  maxPerDay: 6,
  minGapMinutes: 20,
  quietHours: [0, 8],
  dedupeHours: 24,


  whisperQuietMinutes: 1,
  whisperGapMinutes: 30,
  whisperMaxPerDay: 8,


  attemptProbability: 0.35
};


export const OUTREACH_MAX_CHARS = 400;


function fingerprintOf({ text = '', kind = 'text', ref = '' } = {}) {
  const body = String(text).replace(/\s+/g, '').toLowerCase();
  const parts = String(ref || '').trim();
  return `${kind}\u0000${parts}\u0000${body}`;
}


export function beijingHour(now = Date.now()) {
  const value = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', hourCycle: 'h23' })
    .format(new Date(now));
  return Number(value);
}


export function beijingMsOfDay(now = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(now));
  const pick = type => Number(parts.find(x => x.type === type)?.value) || 0;
  return ((pick('hour') % 24) * 3600 + pick('minute') * 60 + pick('second')) * 1000 + (now % 1000);
}


export function inQuietHours(hour, [start, end] = OUTREACH_DEFAULTS.quietHours) {
  const s = Number(start), e = Number(end);
  if (!Number.isFinite(s) || !Number.isFinite(e) || s === e) return false;
  return s < e ? hour >= s && hour < e : hour >= s || hour < e;
}


export class OutreachLedger {
  constructor({ db, now = () => Date.now() } = {}) {
    this.db = db; this.now = now; this.ready = false;
  }
  ensure() {
    if (this.ready || !this.db) return this;
    this.db.exec(`CREATE TABLE IF NOT EXISTS outreach_messages(
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, prompt TEXT NOT NULL,
        fingerprint TEXT NOT NULL, chat TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL, error TEXT NOT NULL DEFAULT '',
        resentAt INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL DEFAULT '');`);
    this.db.exec('CREATE INDEX IF NOT EXISTS outreach_at ON outreach_messages(at);');
    this.db.exec('CREATE INDEX IF NOT EXISTS outreach_fingerprint ON outreach_messages(fingerprint);');


    this.db.exec(`CREATE TABLE IF NOT EXISTS outreach_whispers(
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, text TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '', mood TEXT NOT NULL DEFAULT '');`);
    this.db.exec('CREATE INDEX IF NOT EXISTS outreach_whisper_at ON outreach_whispers(at);');
    this.ready = true; return this;
  }


  migrate() {
    this.ensure();
    if (!this.db) return this;
    const add = (table, column, ddl) => {
      try {
        const cols = this.db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all();
        if (!cols.some(c => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      } catch {                                 }
    };
    add('outreach_messages', 'resentAt', 'resentAt INTEGER NOT NULL DEFAULT 0');


    add('outreach_messages', 'payload', "payload TEXT NOT NULL DEFAULT ''");
    return this;
  }

  record({ id, kind = 'text', prompt = '', ref = '', chat = '', text = '', state = 'attempted', error = '', payload = '' }) {
    this.ensure();
    if (!this.db) return;
    const at = this.now();
    try {
      this.db.prepare(`INSERT INTO outreach_messages(id,at,kind,prompt,fingerprint,chat,text,state,error,payload)
          VALUES(?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET state=excluded.state, error=excluded.error, chat=excluded.chat,
            payload=CASE WHEN excluded.payload!='' THEN excluded.payload ELSE payload END`)
        .run(String(id), at, String(kind), String(prompt).slice(0, 200),
          fingerprintOf({ text: text || prompt, kind, ref }), String(chat), String(text).slice(0, 600),
          String(state), String(error).slice(0, 200),


          typeof payload === 'string' ? payload.slice(0, 8192) : JSON.stringify(payload || '').slice(0, 8192));
    } catch {                    }
  }
  update(id, state, { error = '', chat = '' } = {}) {
    this.ensure();
    if (!this.db) return;
    try { this.db.prepare('UPDATE outreach_messages SET state=?, error=?, chat=? WHERE id=?')
      .run(String(state), String(error).slice(0, 200), String(chat), String(id)); } catch {          }
  }

  sentWithin(hours = 1) {
    this.ensure();
    if (!this.db) return 0;
    try {
      return Number(this.db.prepare("SELECT COUNT(*) n FROM outreach_messages WHERE state='sent' AND at>?")
        .get(this.now() - hours * 3600000)?.n) || 0;
    } catch { return 0; }
  }
  lastSentAt() {
    this.ensure();
    if (!this.db) return 0;
    try { return Number(this.db.prepare("SELECT MAX(at) m FROM outreach_messages WHERE state='sent'").get()?.m) || 0; }
    catch { return 0; }
  }

  seenRecently(fingerprint, hours = OUTREACH_DEFAULTS.dedupeHours) {
    this.ensure();
    if (!this.db) return false;
    try {
      return !!this.db.prepare("SELECT 1 FROM outreach_messages WHERE fingerprint=? AND state='sent' AND at>? LIMIT 1")
        .get(String(fingerprint), this.now() - hours * 3600000);
    } catch { return false; }
  }
  recent(limit = 12) {
    this.ensure();
    if (!this.db) return [];
    try {
      return this.db.prepare('SELECT id,at,kind,text,state,error FROM outreach_messages ORDER BY at DESC LIMIT ?')
        .all(Math.max(1, Math.min(50, Number(limit) || 12)));
    } catch { return []; }
  }


  pendingResend({ now = Date.now(), windowMs = RESEND_WINDOW_MS } = {}) {
    this.ensure();
    if (!this.db) return null;
    try {
      const rows = this.db.prepare(`SELECT id,at,kind,text,prompt,chat,error,state,resentAt,payload
          FROM outreach_messages
          WHERE state='failed' AND resentAt=0 AND at>?
          ORDER BY at DESC LIMIT 5`).all(Number(now) - Number(windowMs));
      for (const row of rows) {
        const verdict = shouldResend({ at: row.at, error: row.error, state: row.state, resentAt: row.resentAt, now, windowMs });
        if (verdict.ok) return row;
      }
      return null;
    } catch { return null; }
  }

  markResent(id, { at = Date.now() } = {}) {
    this.ensure();
    if (!this.db) return;
    try { this.db.prepare('UPDATE outreach_messages SET resentAt=? WHERE id=?').run(Number(at), String(id)); }
    catch {          }
  }

  addWhisper({ id, text, source = '', mood = '', at } = {}) {
    this.ensure();
    if (!this.db || !String(text || '').trim()) return null;
    const when = Number(at) || this.now();
    const key = String(id || `w-${when}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      this.db.prepare('INSERT INTO outreach_whispers(id,at,text,source,mood) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
        .run(key, when, String(text).slice(0, 300), String(source).slice(0, 40), String(mood).slice(0, 40));
    } catch { return null; }
    return key;
  }

  whispers(limit = 5) {
    this.ensure();
    if (!this.db) return [];
    try {
      return this.db.prepare('SELECT id,at,text,source,mood FROM outreach_whispers ORDER BY at DESC LIMIT ?')
        .all(Math.max(1, Math.min(30, Number(limit) || 5)));
    } catch { return []; }
  }

  whispersToday(now = Date.now()) {
    this.ensure();
    if (!this.db) return 0;
    try {


      const startOfDay = now - beijingMsOfDay(now);
      return Number(this.db.prepare('SELECT COUNT(*) n FROM outreach_whispers WHERE at>=?').get(startOfDay)?.n) || 0;
    } catch { return 0; }
  }
  lastWhisperAt() {
    this.ensure();
    if (!this.db) return 0;
    try { return Number(this.db.prepare('SELECT MAX(at) m FROM outreach_whispers').get()?.m) || 0; }
    catch { return 0; }
  }
  stats() {
    this.ensure();
    const c = sql => { try { return Number(this.db.prepare(sql).get()?.n) || 0; } catch { return 0; } };
    return {
      hour: this.sentWithin(1), day: this.sentWithin(24),
      sent: c("SELECT COUNT(*) n FROM outreach_messages WHERE state='sent'"),
      failed: c("SELECT COUNT(*) n FROM outreach_messages WHERE state='failed'"),

      pendingResend: (() => { try {
        return Number(this.db.prepare(`SELECT COUNT(*) n FROM outreach_messages
          WHERE state='failed' AND resentAt=0 AND at>?`).get(this.now() - RESEND_WINDOW_MS)?.n) || 0;
      } catch { return 0; } })(),
      whispers: c('SELECT COUNT(*) n FROM outreach_whispers'),
      whispersToday: this.whispersToday(),
      lastSentAt: this.lastSentAt() || null
    };
  }
}


export const CHANNEL_WARMUP_MS = 55000;


export function channelWarmingUp({ readyAt = 0, now = Date.now(), warmupMs = CHANNEL_WARMUP_MS } = {}) {
  const at = Number(readyAt) || 0;
  if (!at) return false;
  return now - at < Number(warmupMs);
}


export const RESEND_WINDOW_MS = 20 * 60_000;


export function canResend({ error = '' } = {}) {
  const msg = String(error || '');
  if (!msg) return false;

  if (/uncertain|unknown|timeout|timed out|ETIMEDOUT|EPIPE|ECONNRESET|socket hang up/i.test(msg)) return false;

  if (/ASTRBOT_ONEBOT_CALL_FAILED/.test(msg) && /HTTP_5\d\d/.test(msg)) return true;
  return /Platform unavailable|OneBot disconnected|not connected|disconnected|QQ_MESSAGE_EMPTY|EMPTY/i.test(msg);
}


export function shouldResend({ at = 0, error = '', state = 'failed', resentAt = 0, now = Date.now(), windowMs = RESEND_WINDOW_MS } = {}) {
  if (String(state) !== 'failed') return { ok: false, code: 'RESEND_NOT_FAILED' };
  if (resentAt) return { ok: false, code: 'RESEND_ALREADY_DONE' };
  const atMs = Number(at) || 0;
  if (!atMs) return { ok: false, code: 'RESEND_NO_TIME' };
  if (now - atMs > Number(windowMs)) return { ok: false, code: 'RESEND_WINDOW_EXPIRED' };
  if (!canResend({ error })) return { ok: false, code: 'RESEND_UNSAFE_ERROR' };
  return { ok: true };
}


export const WHISPER_QUIET_MS = 60_000;
export const WHISPER_GAP_MS = 30 * 60_000;
export const WHISPER_MAX_PER_DAY = 8;


export const WHISPER_SCHEMA = {
  type: 'object',
  properties: {
    write: { type: 'boolean' },
    heart: { type: 'string' },
    mood: { type: 'string' }
  },
  required: ['write', 'heart', 'mood'],
  additionalProperties: false
};


export function whisperRhythm(settings = {}) {
  const s = { ...OUTREACH_DEFAULTS, ...(settings || {}) };
  const minutes = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n * 60000 : fallback;
  };
  const cap = Number(s.whisperMaxPerDay);
  return {
    quietMs: minutes(s.whisperQuietMinutes, WHISPER_QUIET_MS),
    gapMs: minutes(s.whisperGapMinutes, WHISPER_GAP_MS),
    maxPerDay: Number.isFinite(cap) && cap >= 0 ? cap : WHISPER_MAX_PER_DAY
  };
}


export function shouldWhisper({ lastActivityAt = 0, lastWhisperAt = 0, todayCount = 0, now = Date.now(),
  quietMs = WHISPER_QUIET_MS, gapMs = WHISPER_GAP_MS, maxPerDay = WHISPER_MAX_PER_DAY } = {}) {
  const lastAct = Number(lastActivityAt) || 0;
  const lastW = Number(lastWhisperAt) || 0;


  if (lastAct && lastAct > lastW && now - lastAct < Number(quietMs)) return { ok: false, code: 'WHISPER_NOT_QUIET_YET' };
  if (lastW && now - lastW < Number(gapMs)) return { ok: false, code: 'WHISPER_TOO_SOON' };
  if (Number(todayCount) >= Number(maxPerDay)) return { ok: false, code: 'WHISPER_DAILY_LIMIT' };
  return { ok: true };
}


export function assessWhisper({ settings = {}, ledger, now = Date.now(), lastActivityAt = 0 } = {}) {
  if (!ledger?.whispersToday) return { ok: false, code: 'WHISPER_LEDGER_UNAVAILABLE' };
  const rhythm = whisperRhythm(settings);
  const gate = shouldWhisper({
    lastActivityAt,
    lastWhisperAt: ledger.lastWhisperAt?.() || 0,
    todayCount: ledger.whispersToday(now) || 0,
    now,
    ...rhythm
  });
  if (!gate.ok) return gate;
  return { ok: true, rhythm };
}


export const WHISPER_MAX_CHARS = 200;


export function readWhisper(data) {
  if (!data || typeof data !== 'object') return { ok: false, code: 'WHISPER_NO_RESULT' };
  const mood = String(data.mood ?? '').trim().slice(0, 40);


  if (data.write !== true) return { ok: false, code: 'WHISPER_DECLINED' };
  const raw = String(data.heart ?? '').trim();

  if (/^SKIP$/i.test(raw)) return { ok: false, code: 'WHISPER_DECLINED' };


  const stripped = raw.replace(/^\[心事\]\s*/, '').trim();
  if (!stripped) return { ok: false, code: 'WHISPER_EMPTY_HEART' };
  return { ok: true, heart: stripped.slice(0, WHISPER_MAX_CHARS), mood };
}


export function sessionActivityAt(entry) {
  if (!entry || typeof entry !== 'object') return 0;
  const a = Date.parse(String(entry.lastUsedAt || '')) || 0;
  const b = Date.parse(String(entry?.turn?.updatedAt || '')) || 0;
  return Math.max(a, b);
}


export function assess({ settings = {}, ledger, now = Date.now(), text = '', kind = 'text', ref = '' } = {}) {
  const s = { ...OUTREACH_DEFAULTS, ...(settings || {}) };
  if (s.enabled !== true) return { ok: false, code: 'OUTREACH_DISABLED' };
  if (!ledger) return { ok: false, code: 'OUTREACH_LEDGER_UNAVAILABLE' };
  if (inQuietHours(beijingHour(now), s.quietHours)) return { ok: false, code: 'OUTREACH_QUIET_HOURS' };
  if (ledger.sentWithin(1) >= Number(s.maxPerHour)) return { ok: false, code: 'OUTREACH_HOURLY_LIMIT' };
  if (ledger.sentWithin(24) >= Number(s.maxPerDay)) return { ok: false, code: 'OUTREACH_DAILY_LIMIT' };
  const last = ledger.lastSentAt();
  if (last && now - last < Number(s.minGapMinutes) * 60000) return { ok: false, code: 'OUTREACH_COOLDOWN' };
  if (text && ledger.seenRecently(fingerprintOf({ text, kind, ref }), Number(s.dedupeHours))) {
    return { ok: false, code: 'OUTREACH_DUPLICATE' };
  }
  return { ok: true, settings: s };
}


export function shouldAttemptOutreach({ probability = OUTREACH_DEFAULTS.attemptProbability, random = Math.random } = {}) {
  const raw = probability === null || probability === undefined ? OUTREACH_DEFAULTS.attemptProbability : Number(probability);
  const p = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : OUTREACH_DEFAULTS.attemptProbability;
  if (p >= 1) return true;
  if (p <= 0) return false;
  let roll = 0.5;
  try {
    roll = Number(random());
  } catch { roll = 0.5; }
  if (!Number.isFinite(roll)) roll = 0.5;
  return roll < p;
}


export function buildOutgoing({ text = '', imageFile = '', voiceFile = '' } = {}) {
  const message = [];
  if (text) message.push({ type: 'text', data: { text: String(text) } });
  if (imageFile) message.push({ type: 'image', data: { file: pathToFileURL(String(imageFile)).href } });
  if (voiceFile) message.push({ type: 'record', data: { file: pathToFileURL(String(voiceFile)).href } });
  return message;
}
