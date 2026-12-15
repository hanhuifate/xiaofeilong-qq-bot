


import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class AsrService {
  constructor({ pythonPath = '', modelDir = '', device = 'cuda', compute = 'float16',
    maxQueue = 8, timeoutSeconds = 180, workerPath = '' } = {}) {
    this.pythonPath = String(pythonPath || '');
    this.modelDir = String(modelDir || '');
    this.device = String(device || 'cuda');
    this.compute = String(compute || (this.device === 'cuda' ? 'float16' : 'int8'));
    this.maxQueue = Math.max(1, Number(maxQueue) || 8);
    this.timeoutSeconds = Math.max(20, Number(timeoutSeconds) || 180);
    this.workerPath = String(workerPath || '');
    this.child = null;
    this.pending = new Map();
    this.queue = 0;
    this.ready = false;
    this.starting = null;
    this.lastError = '';
    this.lastRunAt = 0;
    this.runs = 0;
  }

  status() {
    return {
      enabled: !!(this.pythonPath && this.modelDir && fs.existsSync(this.modelDir)),
      pid: this.child?.pid || 0, ready: this.ready, starting: !!this.starting,
      model: path.basename(this.modelDir || ''), device: this.device, compute: this.compute,
      queued: this.queue, runs: this.runs, lastRunAt: this.lastRunAt || null,
      lastError: this.lastError || null,
      note: '转写只回答"说了什么"；配乐、音效、语气等非语言声音不在这里判断。'
    };
  }

  async #ensure() {
    if (this.ready && this.child && !this.child.killed) return;
    if (this.starting) return this.starting;
    this.starting = this.#start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async #start() {
    if (!this.pythonPath) throw Error('ASR_PYTHON_NOT_CONFIGURED');
    if (!fs.existsSync(this.pythonPath)) throw Error('ASR_PYTHON_NOT_FOUND');
    if (!this.modelDir || !fs.existsSync(path.join(this.modelDir, 'model.bin'))) throw Error('ASR_MODEL_NOT_READY');
    if (!this.workerPath || !fs.existsSync(this.workerPath)) throw Error('ASR_WORKER_NOT_FOUND');
    const child = spawn(this.pythonPath, [this.workerPath], {
      cwd: path.dirname(this.workerPath), windowsHide: true,
      env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONIOENCODING: 'utf-8' },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.child = child;
    this.ready = false;
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('ASR_WORKER_START_TIMEOUT')), 120000);
      this._readyResolve = (...args) => { clearTimeout(timer); resolve(...args); };
      this._readyReject = (...args) => { clearTimeout(timer); reject(...args); };
    });
    createInterface({ input: child.stdout }).on('line', line => this.#onLine(line));
    child.stderr?.on('data', data => {
      const text = String(data);

      this.stderrTail = (this.stderrTail || '') + text;
      this.stderrTail = this.stderrTail.slice(-2000);
    });
    child.on('exit', code => {
      this.ready = false;
      const error = `ASR_WORKER_EXITED_${code}`;
      this.lastError = error;
      if (this._readyReject) this._readyReject(Error(error));
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(Error(error));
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


  async transcribe({ audio = '', language = 'zh', model = '', device = '', compute = '', timeoutSeconds = 0 } = {}) {
    if (!audio || !fs.existsSync(audio)) return { ok: false, error: 'AUDIO_FILE_MISSING' };
    if (this.queue >= this.maxQueue) return { ok: false, error: 'ASR_QUEUE_FULL', queued: this.queue };
    this.queue++;
    try {
      await this.#ensure();
      const id = randomUUID();
      const payload = { id, command: 'transcribe', audio, language,
        model: model || this.modelDir,
        device: device || this.device,
        compute: compute || this.compute };
      const timeout = Math.max(20, Number(timeoutSeconds) || this.timeoutSeconds);
      const response = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(Error('ASR_TIMEOUT'));
        }, timeout * 1000);
        this.pending.set(id, { resolve, reject, timer });
        try {
          this.child.stdin.write(JSON.stringify(payload) + '\n');
        } catch {
          clearTimeout(timer); this.pending.delete(id); reject(Error('ASR_WORKER_WRITE_FAILED'));
        }
      });
      this.runs++;
      this.lastRunAt = Date.now();
      if (!response.ok) { this.lastError = String(response.error || 'ASR_FAILED').slice(0, 300); return { ok: false, ...response }; }
      return response;
    } catch (error) {
      this.lastError = String(error.message || error).slice(0, 300);
      return { ok: false, error: this.lastError };
    } finally {
      this.queue--;
    }
  }


  cancel() {
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(Error('ASR_CANCELLED')); }
    this.pending.clear();
    try { this.child?.kill(); } catch {            }
    this.ready = false;
    this.child = null;
    return { ok: true, cancelled: true };
  }

  stop() { try { this.child?.kill(); } catch {                    } this.child = null; this.ready = false; }
}
