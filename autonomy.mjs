


import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AUTONOMY_DEFAULT_CAPABILITIES } from './capabilities.mjs';

const MAX_HISTORY = 30;

const MAX_TASKS = 12;

export class Autonomy {
  constructor({ root, store = null, now = Date.now, owner = '' } = {}) {
    this.root = root;
    this.store = store;
    this.now = now;
    this.owner = String(owner || '');
    this.file = path.join(root, 'data', 'autonomy.json');
  }


  #read() {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      const history = Array.isArray(value?.history) ? value.history : [];
      if (Array.isArray(value?.tasks)) return { tasks: value.tasks.filter(Boolean), history };
      return { tasks: value?.task ? [value.task] : [], history };
    } catch { return { tasks: [], history: [] }; }
  }


  #write(value) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tasks = Array.isArray(value?.tasks) ? value.tasks : [];
    const active = tasks.filter(task => task?.status === 'active');
    const legacy = active.find(task => /^studio:/.test(String(task.sessionId || '')))
      || active[active.length - 1] || tasks[tasks.length - 1] || null;
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp,
      JSON.stringify({ ...value, ...(legacy ? { task: legacy } : {}) }, null, 2) + '\n');
    fs.renameSync(temp, this.file);
  }


  #prune(tasks) {
    const at = this.now();
    const keep = tasks.filter(task => task?.status === 'active'
      || (task?.closedAt && at - Number(task.closedAt) < 24 * 60 * 60 * 1000));
    return keep.slice(-MAX_TASKS);
  }


  current(sessionId = '') {
    const want = String(sessionId || '');
    const { tasks } = this.#read();
    for (let i = tasks.length - 1; i >= 0; i--) {
      const task = tasks[i];
      if (!task || task.status !== 'active') continue;
      if (task.expiresAt && Number(task.expiresAt) < this.now()) continue;
      if (want && String(task.sessionId || '') !== want) continue;
      return task;
    }
    return null;
  }


  byId(id) {
    const want = String(id || '');
    if (!want) return null;
    const { tasks } = this.#read();
    for (let i = tasks.length - 1; i >= 0; i--) {
      const task = tasks[i];
      if (!task || String(task.id || '') !== want) continue;
      if (task.status !== 'active') return null;
      if (task.expiresAt && Number(task.expiresAt) < this.now()) return null;
      return task;
    }
    return null;
  }


  activeTasks() {
    return this.#read().tasks.filter(task => task?.status === 'active'
      && !(task.expiresAt && Number(task.expiresAt) < this.now()));
  }

  isPaused() { return this.#read().tasks.some(task => task?.status === 'paused'); }


  mint({ purpose = '', capabilities = null, budget = null, minutes = 120, delegator = '', target = 0,
    skipLimit = 0, sessionId = '' } = {}) {
    const at = this.now();
    const caps = Array.isArray(capabilities) && capabilities.length
      ? capabilities.map(String)
      : [...AUTONOMY_DEFAULT_CAPABILITIES];
    const task = {
      id: randomUUID(),
      kind: 'autonomous',
      actor: 'self',
      delegator: String(delegator || this.owner || ''),
      purpose: String(purpose || '').slice(0, 200),
      capabilities: caps,
      budget: { coin: 2, browse: 8, ...(budget || {}) },


      ...(Number(target) > 0 ? { target: Math.min(8, Math.round(Number(target))) } : {}),
      ...(Number(skipLimit) > 0 ? { skipLimit: Math.min(8, Math.round(Number(skipLimit))) } : {}),
      ...(sessionId ? { sessionId: String(sessionId) } : {}),
      status: 'active',
      createdAt: at,
      expiresAt: at + Math.max(5, Math.min(720, Number(minutes) || 120)) * 60000
    };
    const { tasks, history } = this.#read();
    this.#write({ tasks: this.#prune([...tasks, task]), history });
    try { this.store?.audit?.('global', 'autonomy', 'mint', { id: task.id, purpose: task.purpose, caps }); } catch {}
    return task;
  }


  context(task = this.current()) {
    if (!task) return null;
    return { ...task, verified: true };
  }


  pause(reason = '') {
    const { tasks, history } = this.#read();
    const closed = [];
    for (const task of tasks) {
      if (!task || task.status !== 'active') continue;
      task.status = 'paused';
      task.closedAt = this.now();
      task.note = String(reason || '').slice(0, 300);
      history.unshift({ id: task.id, purpose: task.purpose, status: 'paused', at: task.closedAt, note: task.note });
      closed.push(task);
    }
    if (closed.length) {
      this.#write({ tasks: this.#prune(tasks), history: history.slice(0, MAX_HISTORY) });
      for (const task of closed) {
        try { this.store?.audit?.('global', 'autonomy', 'paused', { id: task.id, note: task.note }); } catch {}
      }
    }
    return closed[0] || null;
  }


  resume() {
    const { tasks, history } = this.#read();
    const back = [];
    for (const task of tasks) {
      if (!task || task.status !== 'paused') continue;
      task.status = 'active';
      delete task.closedAt;
      if (!task.expiresAt || Number(task.expiresAt) < this.now()) {
        task.expiresAt = this.now() + 120 * 60000;
      }
      back.push(task);
    }
    if (back.length) this.#write({ tasks: this.#prune(tasks), history });
    return back[back.length - 1] || null;
  }


  finish({ result = '', reason = 'done', id = '' } = {}) { return this.#close('finished', result || reason, id); }

  #close(status, note, id = '') {
    const { tasks, history } = this.#read();
    const want = String(id || '');
    let task = null;
    if (want) task = tasks.find(item => item && String(item.id || '') === want) || null;
    if (!task) {

      for (let i = tasks.length - 1; i >= 0; i--) {
        if (tasks[i]?.status === 'active') { task = tasks[i]; break; }
      }
    }
    if (!task) return null;
    task.status = status;
    task.closedAt = this.now();
    task.note = String(note || '').slice(0, 300);
    history.unshift({ id: task.id, purpose: task.purpose, status, at: task.closedAt, note: task.note });
    this.#write({ tasks: this.#prune(tasks), history: history.slice(0, MAX_HISTORY) });
    try { this.store?.audit?.('global', 'autonomy', status, { id: task.id, note: task.note }); } catch {}
    return task;
  }


  brief() {
    const { tasks, history } = this.#read();
    const shape = task => (task ? {
      id: task.id, status: task.status, purpose: task.purpose, sessionId: task.sessionId || '',
      capabilities: task.capabilities, budget: task.budget,
      createdAt: task.createdAt, expiresAt: task.expiresAt, note: task.note || ''
    } : null);
    const running = this.activeTasks();
    const newest = tasks.length ? tasks[tasks.length - 1] : null;
    return {
      active: running.length > 0,
      task: shape(this.current() || newest),
      activeTasks: running.map(shape),
      recent: history.slice(0, 8)
    };
  }
}
