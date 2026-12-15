import fs from 'node:fs';
import path from 'node:path';


export const SESSION_FILE = 'bili-run.json';

export const SKIP_LIMIT_HARD_CAP = 8;
export const TECH_RETRY_LIMIT = 2;

export function sessionPath(root) {
  return path.join(String(root || '.'), 'data', SESSION_FILE);
}

export function emptySession(now = Date.now) {
  return {
    id: '', state: 'idle', target: 0, skipLimit: 0,
    completed: 0, skipped: 0, failed: 0, cached: 0,
    scanned: [], skippedList: [], failedList: [],
    startedAt: Number(now()) || Date.now(), endedAt: 0, endedReason: '',
    stopRequested: false, source: '', topics: [], retries: 0
  };
}

export class BiliSession {
  constructor({ root = '.', now = Date.now } = {}) {
    this.root = root || '.';
    this.now = now;
    this.file = sessionPath(this.root);
    this.data = emptySession(now);
  }

  get path() { return this.file; }

  read() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = { ...emptySession(this.now), ...raw };
    } catch { this.data = emptySession(this.now); }
    return this;
  }

  save() {

    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
    return this;
  }


  start({ target = 1, source = '', topics = [] } = {}) {
    const n = Math.max(1, Math.min(SKIP_LIMIT_HARD_CAP, Math.round(Number(target) || 1)));
    this.data = {
      ...emptySession(this.now),
      id: 's' + String(this.now()) .slice(-10),
      state: 'running', target: n,

      skipLimit: n,
      source: String(source || ''), topics: Array.isArray(topics) ? topics.slice(0, 4) : [],
      startedAt: this.now()
    };
    this.save();
    return this.snapshot();
  }

  get active() { return this.data.state === 'running'; }
  get remaining() { return Math.max(0, this.data.target - this.data.completed); }
  get skipLeft() { return Math.max(0, this.data.skipLimit - this.data.skipped); }
  get retryLeft() { return Math.max(0, TECH_RETRY_LIMIT - (this.data.retries || 0)); }

  get exhausted() {
    if (!this.active) return false;
    if (this.remaining <= 0) return true;
    if (this.skipLeft <= 0 && (this.data.failed || 0) > 0 && this.retryLeft <= 0) return true;
    return false;
  }


  begin(bvid, { title = '', why = [] } = {}) {
    if (!this.active) return { ok: false, code: 'SESSION_IDLE' };
    const id = String(bvid || '');
    if (!id) return { ok: false, code: 'BVID_REQUIRED' };
    const seen = this.data.scanned.find(x => x.bvid === id);
    if (seen) return { ok: false, code: 'ALREADY_IN_SESSION', entry: seen };
    const entry = { bvid: id, title: String(title || ''), why: Array.isArray(why) ? why.slice(0, 3) : [],
      at: this.now(), outcome: 'pending' };
    this.data.scanned.push(entry);
    this.save();
    return { ok: true, entry };
  }


  record(bvid, outcome, { title = '', note = '' } = {}) {
    if (!this.active) return { ok: false, code: 'SESSION_IDLE' };
    const id = String(bvid || '');
    const entry = this.data.scanned.find(x => x.bvid === id);
    if (entry && entry.outcome !== 'pending') return { ok: false, code: 'ALREADY_RECORDED', entry };
    const kind = String(outcome || '').toLowerCase();
    if (!['completed', 'skipped', 'failed', 'cached'].includes(kind)) return { ok: false, code: 'OUTCOME_INVALID' };
    if (kind === 'skipped' && this.skipLeft <= 0) return { ok: false, code: 'SKIP_BUDGET_EXHAUSTED', skipLeft: 0 };
    if (kind === 'failed') {

      if (this.retryLeft <= 0) return { ok: false, code: 'RETRY_BUDGET_EXHAUSTED' };
      this.data.retries = (this.data.retries || 0) + 1;
    }
    const row = entry || { bvid: id, title: String(title || ''), why: [], at: this.now() };
    row.outcome = kind;
    row.title = String(title || row.title || '');
    row.note = String(note || '').slice(0, 160);
    row.recordedAt = this.now();
    if (!entry) this.data.scanned.push(row);
    if (kind === 'completed') this.data.completed = (this.data.completed || 0) + 1;
    if (kind === 'skipped') {
      this.data.skipped = (this.data.skipped || 0) + 1;
      this.data.skippedList.push({ bvid: id, title: row.title, note: row.note, at: row.recordedAt });
    }
    if (kind === 'failed') {
      this.data.failed = (this.data.failed || 0) + 1;
      this.data.failedList.push({ bvid: id, title: row.title, note: row.note, at: row.recordedAt });
    }
    if (kind === 'cached') this.data.cached = (this.data.cached || 0) + 1;
    this.save();
    return { ok: true, entry: row, snapshot: this.snapshot() };
  }


  skip(bvid, { title = '', note = '' } = {}) {
    return this.record(bvid, 'skipped', { title, note });
  }

  requestStop(reason = 'model') {
    if (!this.active) return this.snapshot();
    this.data.stopRequested = true;
    this.data.endedReason = String(reason || 'model');
    this.save();
    return this.snapshot();
  }


  finish({ reason = '' } = {}) {
    if (!this.active) return this.snapshot();
    const why = String(reason || this.data.endedReason || 'done');
    this.data.state = 'ended';
    this.data.endedAt = this.now();
    this.data.endedReason = why === 'done' && this.remaining <= 0 ? 'target_done' : why;
    this.save();
    return this.snapshot();
  }

  snapshot() {
    const d = this.data;
    return {
      id: d.id, state: d.state, target: d.target, skipLimit: d.skipLimit,
      completed: d.completed || 0, skipped: d.skipped || 0, failed: d.failed || 0, cached: d.cached || 0,
      skipLeft: this.skipLeft, retryLeft: this.retryLeft, remaining: this.remaining,
      exhausted: this.exhausted, endedReason: this.endedReason || '',
      startedAt: d.startedAt, endedAt: d.endedAt || 0,
      scanned: d.scanned || [], skippedList: d.skippedList || [], failedList: d.failedList || [],
      line: this.line()
    };
  }


  line() {
    const d = this.data;
    if (d.state === 'idle') return '这次还没开始。';
    const parts = [`目标 ${d.target} 个，看完 ${d.completed || 0} 个`];
    if (d.skipped) parts.push(`没兴趣跳过 ${d.skipped}/${d.skipLimit}`);
    if (d.failed) parts.push(`请求失败 ${d.failed} 个`);
    if (d.cached) parts.push(`内容没变复用 ${d.cached} 个`);
    if (d.state === 'ended') {
      const why = { target_done: '完成目标', skip_exhausted: '跳过用完提前结束', no_more: '没有可看的了',
        stopped: '她主动结束', interrupted: '服务重启中断' }[d.endedReason] || d.endedReason;
      parts.push(`已结束（${why}）`);
    }
    return parts.join(' · ');
  }
}

export default BiliSession;
