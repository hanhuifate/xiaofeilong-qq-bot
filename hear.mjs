


import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class AudioHearService {
  constructor({ pythonPath = '', modelDir = '', device = 'cuda', quant = '4bit',
    maxQueue = 3, timeoutSeconds = 240, workerPath = '', idleUnloadMs = 12 * 60 * 1000 } = {}) {
    this.pythonPath = String(pythonPath || '');
    this.modelDir = String(modelDir || '');
    this.device = String(device || 'cuda');
    this.quant = String(quant || '4bit');
    this.maxQueue = Math.max(1, Number(maxQueue) || 3);
    this.timeoutSeconds = Math.max(30, Number(timeoutSeconds) || 240);
    this.workerPath = String(workerPath || '');
    this.idleUnloadMs = Math.max(60_000, Number(idleUnloadMs) || 12 * 60 * 1000);
    this.child = null;
    this.pending = new Map();
    this.queue = 0;
    this.ready = false;
    this.starting = null;
    this.lastError = '';
    this.lastRunAt = 0;
    this.runs = 0;
    this.lastResult = null;
    this.stderrTail = '';
  }


  #modelComplete() {
    if (!this.modelDir || !fs.existsSync(this.modelDir)) return false;
    try {
      const index = JSON.parse(fs.readFileSync(path.join(this.modelDir, 'model.safetensors.index.json'), 'utf8'));
      const shards = [...new Set(Object.values(index.weight_map || {}))];
      if (!shards.length) return false;
      return shards.every(name => {
        const file = path.join(this.modelDir, name);
        return fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024;
      });
    } catch { return false; }
  }

  status() {
    return {
      enabled: this.#modelComplete() && !!this.pythonPath,
      ready: this.ready, pid: this.child?.pid || 0, starting: !!this.starting,
      model: path.basename(this.modelDir || ''), device: this.device, quant: this.quant,
      modelComplete: this.#modelComplete(),
      queued: this.queue, runs: this.runs, lastRunAt: this.lastRunAt || null,
      lastError: this.lastError || null,
      lastResult: this.lastResult,
      note: '独立音频模型真的收到音频；它回答的是"听到什么"，不是"主对话模型听到了"。'
    };
  }

  async #ensure() {
    if (this.ready && this.child && !this.child.killed) return;
    if (this.starting) return this.starting;
    this.starting = this.#start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async #start() {
    if (!this.pythonPath) throw Error('HEAR_PYTHON_NOT_CONFIGURED');
    if (!fs.existsSync(this.pythonPath)) throw Error('HEAR_PYTHON_NOT_FOUND');
    if (!this.#modelComplete()) throw Error('HEAR_MODEL_NOT_READY');
    if (!this.workerPath || !fs.existsSync(this.workerPath)) throw Error('HEAR_WORKER_NOT_FOUND');

    const child = spawn(this.pythonPath, [this.workerPath], {
      cwd: path.dirname(this.workerPath), windowsHide: true,
      env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONIOENCODING: 'utf-8',
        ...(process.env.DFL_CUDA_LIB_DIR ? { DFL_CUDA_LIB_DIR: process.env.DFL_CUDA_LIB_DIR } : {}) },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.child = child;
    this.ready = false;
    this.stderrTail = '';
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('HEAR_WORKER_START_TIMEOUT')), 240000);
      this._readyResolve = (...args) => { clearTimeout(timer); resolve(...args); };
    });
    createInterface({ input: child.stdout }).on('line', line => this.#onLine(line));
    child.stderr?.on('data', data => {
      this.stderrTail = (this.stderrTail + String(data)).slice(-3000);
    });
    child.on('exit', code => {
      this.ready = false;
      const error = `HEAR_WORKER_EXITED_${code}`;
      this.lastError = error;
      try { this._readyResolve && this._readyResolve(null); } catch {                 }
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.resolve({ ok: false, error });
      }
      this.pending.clear();
      this.child = null;
    });
    await ready;
    this.ready = true;
  }

  #onLine(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.event === 'ready') { this._readyResolve?.(true); return; }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    entry.resolve(message);
  }


  async analyze({ audio = '', focus = 'sound', maxTokens = 320, timeoutSeconds = 0, transcript = '' } = {}) {
    if (!audio || !fs.existsSync(audio)) return { ok: false, error: 'AUDIO_FILE_MISSING' };
    if (this.queue >= this.maxQueue) return { ok: false, error: 'HEAR_QUEUE_FULL', queued: this.queue };
    this.queue++;
    const started = Date.now();
    try {
      await this.#ensure();
      const id = randomUUID();

      const payload = { id, command: 'analyze', audio, focus, maxTokens,
        transcript: String(transcript || '').slice(0, 4000),
        model: this.modelDir, device: this.device, quant: this.quant };
      const timeout = Math.max(30, Number(timeoutSeconds) || this.timeoutSeconds);
      const response = await new Promise(resolve => {
        const timer = setTimeout(() => {
          this.pending.delete(id);

          resolve({ ok: false, error: 'HEAR_TIMEOUT' });
        }, timeout * 1000);
        this.pending.set(id, { resolve, timer });
        try {
          this.child.stdin.write(JSON.stringify(payload) + '\n');
        } catch {
          clearTimeout(timer); this.pending.delete(id); resolve({ ok: false, error: 'HEAR_WORKER_WRITE_FAILED' });
        }
      });
      this.runs++;
      this.lastRunAt = Date.now();
      if (!response.ok) {
        this.lastError = String(response.error || 'HEAR_FAILED').slice(0, 300);
        return { ...response, ok: false, elapsedMs: Date.now() - started,
          ...(this.stderrTail ? { stderrTail: this.stderrTail.slice(-600) } : {}) };
      }
      const summary = {
        model: response.model, quant: response.quant, device: response.device,
        audioSeconds: response.audioSeconds, answeredAt: Date.now()
      };
      this.lastResult = summary;
      return { ...response, elapsedMs: Date.now() - started };
    } catch (error) {
      this.lastError = String(error.message || error).slice(0, 300);
      return { ok: false, error: this.lastError };
    } finally {
      this.queue--;
    }
  }


  unload() {
    if (!this.child) return { ok: true, unloaded: false };
    try { this.child.kill(); } catch {            }
    this.child = null;
    this.ready = false;
    return { ok: true, unloaded: true };
  }


  sweep() {
    if (!this.child || this.pending.size || this.queue) return { ok: true, unloaded: false };
    if (!this.lastRunAt || Date.now() - this.lastRunAt < this.idleUnloadMs) return { ok: true, unloaded: false };
    return this.unload();
  }


  cancel() {
    const had = this.pending.size;
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.resolve({ ok: false, error: 'HEAR_CANCELLED' }); }
    this.pending.clear();
    try { this.child?.kill(); } catch {                    }
    this.child = null;
    this.ready = false;
    return { ok: had > 0, cancelled: had > 0 };
  }

  stop() { try { this.child?.kill(); } catch {                    } this.child = null; this.ready = false; }
}
