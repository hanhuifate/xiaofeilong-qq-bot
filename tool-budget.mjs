


export const WRITE_TOOLS = new Set([
  'bili_interact', 'bili_share', 'bili_note', 'bili_inbox',
  'qq_voice', 'qq_sticker', 'qq_image', 'qq_qzone', 'qq_avatar', 'qq_poke',
  'qq_memory', 'qq_self', 'qq_browser',


  'qq_model',


  'qq_recall'
]);


export const READ_TOOLS = new Set([
  'qq_bili', 'bili_frames', 'bili_history', 'bili_knowledge', 'bili_audio',
  'qq_context', 'qq_ocr', 'qq_help', 'qq_status', 'qq_sessions', 'qq_search'
]);

const DEFAULT_LIMITS = { read: 8, write: 8, total: 22, silentStreak: 4 };


export function actionKey(tool, args = {}) {
  const shape = {};
  for (const name of Object.keys(args).sort()) {
    const value = args[name];
    if (value === undefined || value === null || value === '') continue;
    shape[name] = value;
  }
  return `${String(tool)}:${JSON.stringify(shape)}`;
}

export class ToolBudget {
  constructor({ limits = {}, now = () => Date.now() } = {}) {
    const merged = { ...DEFAULT_LIMITS };
    for (const key of Object.keys(DEFAULT_LIMITS)) {
      const value = Number(limits[key]);
      if (Number.isFinite(value) && value > 0) merged[key] = Math.floor(value);
    }
    this.limits = merged;
    this.now = now;
    this.read = 0;
    this.write = 0;
    this.total = 0;
    this.silentStreak = 0;
    this.startedAt = now();
    this.ledger = new Map();
    this.saved = [];
  }


  phase(tool, args = {}) {
    if (tool === 'video_memory') {
      const op = String(args?.operation || 'list');
      return ['note', 'update', 'delete'].includes(op) ? 'write' : 'read';
    }
    if (WRITE_TOOLS.has(tool)) return 'write';
    if (READ_TOOLS.has(tool)) return 'read';

    return 'write';
  }

  #used(phase) { return phase === 'write' ? this.write : this.read; }
  #limit(phase) { return phase === 'write' ? this.limits.write : this.limits.read; }


  take(tool, phase = null, args = {}) {
    phase = phase || this.phase(tool, args);
    if (this.total >= this.limits.total) {
      return { ok: false, code: 'TOTAL_EXHAUSTED', phase, remaining: this.remaining(phase) };
    }
    if (this.#used(phase) >= this.#limit(phase)) {
      return { ok: false, code: 'PHASE_EXHAUSTED', phase, remaining: this.remaining(phase) };
    }
    if (phase === 'write') this.write++; else this.read++;
    this.total++;
    return { ok: true, phase, index: this.total, remaining: this.remaining(phase) };
  }

  remaining(phase) {
    const left = n => Math.max(0, n);
    return {
      ...(phase ? { [phase]: left(this.#limit(phase) - this.#used(phase)) } : {}),
      read: left(this.limits.read - this.read),
      write: left(this.limits.write - this.write),
      total: left(this.limits.total - this.total),
      limits: { read: this.limits.read, write: this.limits.write, total: this.limits.total }
    };
  }


  status(phase) {
    const left = this.remaining(phase);
    const tight = left.total <= 3 || left.write <= 1 || left.read <= 1;
    const dead = left.total === 0;
    return {
      used: this.total, phase: phase || null,
      read: { used: this.read, limit: this.limits.read, left: left.read },
      write: { used: this.write, limit: this.limits.write, left: left.write },
      total: { used: this.total, limit: this.limits.total, left: left.total },
      tight, dead,
      hint: dead ? '这一轮的工具体力用完了。现在直接给结论，把没做完的事写成一句话交给她自己下轮做，也可以保存成待办。'
        : tight ? `快到头了：读还能 ${left.read} 次、写还能 ${left.write} 次。该收尾了，别再开新的查询。`
        : ''
    };
  }


  record(tool, key, state, { detail = '', phase, duplicate = false } = {}) {
    const prev = this.ledger.get(key);
    const entry = {
      tool, action: key, state, phase: phase || this.phase(tool),
      detail: String(detail || '').slice(0, 300),
      at: this.now(), attempts: (prev?.attempts || 0) + 1,
      ...(duplicate ? { duplicate: true } : {})
    };
    this.ledger.set(key, entry);
    return entry;
  }


  seed(action) {
    if (typeof action !== 'string' || !action.includes(':')) return false;
    const tool = action.slice(0, action.indexOf(':'));
    if (this.ledger.has(action)) return false;
    this.ledger.set(action, { tool, action, state: 'ok', phase: this.phase(tool),
      detail: '上一回合已经成功，本回合不重放', at: this.now(), attempts: 1, carried: true });
    return true;
  }


  previous(key) { return this.ledger.get(key) || null; }


  replayable(key) {
    const prev = this.ledger.get(key);
    return prev && prev.state === 'ok' ? prev : null;
  }

  failedStreak(state) {
    if (state === 'failed' || state === 'unknown') this.silentStreak++; else this.silentStreak = 0;
    return this.silentStreak;
  }

  exhaustedStreak() { return this.silentStreak >= this.limits.silentStreak; }


  pending() {
    return [...this.ledger.values()]
      .filter(x => x.state !== 'ok')


      .map(x => {
        const action = String(x.action || '');
        const tool = String(x.tool || '');
        return { tool, action: action.startsWith(tool + '.') ? action.slice(tool.length + 1) : action,
          state: x.state, detail: x.detail };
      });
  }


  roster() {
    const rows = [...this.ledger.values()].map(x => ({
      tool: x.tool, state: x.state,
      ...(x.detail ? { detail: x.detail.slice(0, 80) } : {}),
      ...(x.duplicate ? { duplicate: true } : {})
    }));
    const okCount = rows.filter(x => x.state === 'ok').length;
    const failed = rows.filter(x => x.state === 'failed').length;
    const unknown = rows.filter(x => x.state === 'unknown').length;
    const denied = rows.filter(x => x.state === 'budget_denied').length;
    return {
      actions: rows, ok: okCount, failed, unknown, denied,

      ...(failed || unknown || denied
        ? { line: `本回合：成功 ${okCount} 个、失败 ${failed} 个、结果未知 ${unknown} 个、被预算挡住 ${denied} 个。按各自的结果说，不要用其中一个的失败概括全部。` }
        : {})
    };
  }

  done() {
    return [...this.ledger.values()].filter(x => x.state === 'ok')


      .map(x => ({ tool: x.tool, action: x.action, state: x.state, detail: x.detail }));
  }

  summary() {
    return { ...this.status(null), startedAt: this.startedAt, elapsedMs: this.now() - this.startedAt,
      actions: [...this.ledger.values()].map(x => ({ tool: x.tool, state: x.state, phase: x.phase, attempts: x.attempts, detail: x.detail })) };
  }
}


export function withBudget(data, budget) {
  if (!budget) return data;
  if (data && typeof data === 'object' && !Array.isArray(data)) return { ...data, budget };
  return { data, budget };
}
