


import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';


export const DEFAULT_LIMITS = {

  maxConcurrentJobs: 1,

  maxHeavyProcs: 1,

  heavyTimeoutMs: 30 * 60 * 1000,

  maxPerTick: 1,

  tickIntervalMs: 15000
};


class HeavyGate {
  constructor(limit = 1) { this.limit = Math.max(1, Number(limit) || 1); this.active = 0; this.waiters = []; }
  async acquire() {
    if (this.active < this.limit) { this.active++; return () => this.release(); }
    await new Promise(resolve => this.waiters.push(resolve));
    this.active++;
    return () => this.release();
  }
  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
  get busy() { return this.active >= this.limit; }
}


function acquireSingleFlight(file, {staleMs = 10 * 60 * 1000,
  hardStaleMs = 4 * 60 * 60 * 1000, now = Date.now,
  pidAlive = defaultPidAlive} = {}) {
  try {
    const stat = fs.statSync(file);
    let holder = null;
    try { holder = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {                }
    const gone = holder?.pid ? !pidAlive(Number(holder.pid)) : false;
    const alive = !!holder?.pid && !gone;
    const age = now() - stat.mtimeMs;


    const expired = alive ? age > hardStaleMs : age > staleMs;
    if (expired || gone) {

      fs.rmSync(file, {force: true});


      try {
        fs.writeFileSync(file, JSON.stringify({pid: process.pid, at: now()}), {flag: 'wx'});
      } catch (error) {
        if (error?.code === 'EEXIST') return {ok: false, holder: null};
        throw error;
      }


      return {ok: true, reclaimed: true, holder, hardReclaimed: alive};
    }
    return {ok: false, holder};
  } catch {                   }
  try {
    fs.writeFileSync(file, JSON.stringify({pid: process.pid, at: now()}), {flag: 'wx'});
    return {ok: true, reclaimed: false};
  } catch (error) {
    if (error?.code === 'EEXIST') return {ok: false, holder: null};
    throw error;
  }
}


function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}


export const STEP_RESULTS = ['moved', 'waiting', 'paused', 'failed', 'done'];

export class StudioWorker {


  constructor({store, steps = {}, workspace, limits = {}, now = () => Date.now(),
    leaseMs = 120000, beatMs = 60000}) {
    if (!store) throw Error('STUDIO_WORKER_NO_STORE');
    if (!workspace) throw Error('STUDIO_WORKER_NO_WORKSPACE');
    this.store = store;
    this.steps = steps;
    this.workspace = workspace;
    this.limits = {...DEFAULT_LIMITS, ...limits};
    this.now = now;

    this.leaseMs = Math.max(1000, Number(leaseMs) || 120000);
    this.beatMs = Math.max(10, Number(beatMs) || 60000);
    this.gate = new HeavyGate(this.limits.maxHeavyProcs);
    this.running = new Set();
    this.stopRequested = false;
    this.stats = {ticks: 0, moved: 0, waiting: 0, paused: 0, failed: 0, skippedLock: 0};
  }


  jobDir(jobId) {
    const dir = path.join(this.workspace, 'jobs', String(jobId));
    fs.mkdirSync(dir, {recursive: true});
    return dir;
  }


  async heavy(label, fn, {timeoutMs = this.limits.heavyTimeoutMs} = {}) {
    const release = await this.gate.acquire();
    const started = this.now();


    let timer = null;
    try {
      const result = await Promise.race([
        fn(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(Error('STUDIO_HEAVY_TIMEOUT'),
            {code: 'STUDIO_HEAVY_TIMEOUT'})), timeoutMs);
        })
      ]);
      return {ok: true, result, elapsedMs: this.now() - started, label};
    } catch (error) {
      return {ok: false, code: error?.code || 'STUDIO_HEAVY_FAILED', error: String(error?.message || error),
        elapsedMs: this.now() - started, label};
    } finally {
      if (timer) clearTimeout(timer);
      release();
    }
  }


  #gate(id) {
    const job = this.store.get(id);
    if (!job) return {ok: false, why: 'gone'};
    if (this.stopRequested) return {ok: false, why: 'stopping'};
    if (job.paused) return {ok: false, why: 'paused'};
    const control = this.store.control(id);
    if (control?.paused) return {ok: false, why: 'paused'};
    const leased = this.store.lease(id, this.leaseMs);
    if (!leased.ok) return {ok: false, why: 'lease-taken'};
    return {ok: true, job};
  }


  async tickOne(id) {
    const gate = this.#gate(id);
    if (!gate.ok) {
      if (gate.why === 'paused') this.stats.paused++;
      return {id, result: gate.why === 'paused' ? 'paused' : 'waiting', why: gate.why};
    }
    const job = gate.job;
    const handler = this.steps[job.state];
    if (typeof handler !== 'function') {
      this.store.release(id);
      return {id, result: 'waiting', why: `no-step-for:${job.state}`};
    }


    const beat = setInterval(() => {
      try {
        if (typeof this.store.renew === 'function') this.store.renew(id, this.leaseMs);
      } catch {                             }
    }, this.beatMs);
    beat.unref?.();
    try {
      const out = await handler({job, store: this.store, worker: this, dir: this.jobDir(id)});
      const result = STEP_RESULTS.includes(out?.result) ? out.result : 'moved';
      if (result === 'moved') this.stats.moved++;
      else if (result === 'waiting') this.stats.waiting++;
      else if (result === 'paused') this.stats.paused++;
      else if (result === 'failed') this.stats.failed++;
      this.store.event(id, 'tick', {state: job.state, result, note: out?.note || ''});
      return {id, result, state: job.state, note: out?.note || ''};
    } catch (error) {
      this.stats.failed++;

      this.store.patch(id, {errorCode: error?.code || 'STEP_FAILED',
        errorText: String(error?.message || error).slice(0, 300), attempts: (job.attempts || 0) + 1});
      this.store.event(id, 'step_failed', {state: job.state, code: error?.code || 'STEP_FAILED',
        message: String(error?.message || error).slice(0, 300)});
      return {id, result: 'failed', error: String(error?.message || error)};
    } finally {
      clearInterval(beat);
      this.store.release(id);
      this.running.delete(id);
    }
  }


  async tick({lockFile = null, now = this.now(), onlyChat = null, onlyJob = null} = {}) {
    this.stats.ticks++;

    const at = typeof now === 'function' ? Number(now()) : Number(now) || this.now();
    const scope = {onlyChat, onlyJob};
    if (lockFile) {
      const lock = acquireSingleFlight(lockFile, {now: () => at});
      if (!lock.ok) {
        this.stats.skippedLock++;
        return {ok: true, skipped: 'locked', holder: lock.holder};
      }
      try {
        return await this.#runOnce(at, scope);
      } finally {
        try { fs.rmSync(lockFile, {force: true}); } catch {            }
      }
    }
    return this.#runOnce(at, scope);
  }


  #inScope(job, {onlyChat, onlyJob}) {
    if (onlyJob) return String(job.id) === String(onlyJob);
    if (onlyChat) return String(job.ownerChat || '') === String(onlyChat);
    return true;
  }

  async #runOnce(now, scope = {}) {
    const scoped = !!(scope.onlyChat || scope.onlyJob);


    const recovered = scoped ? {skipped: 'scoped', interrupted: 0, uncertain: 0} : this.store.recover(now);
    const due = this.store.runnable(now).filter(job => this.#inScope(job, scope))
      .slice(0, this.limits.maxPerTick);
    const results = [];
    for (const job of due) {
      if (this.stopRequested) break;
      results.push(await this.tickOne(job.id));
    }
    return {ok: true, recovered, results, stats: {...this.stats},
      scope: scoped ? scope : null};
  }


  status({lockFile = null} = {}) {
    const base = {running: this.running.size > 0, inFlight: [...this.running],
      stats: {...this.stats}, limits: this.limits, stopped: this.stopRequested,
      gateBusy: this.gate.busy};
    if (!lockFile) return {...base, lockHeldBy: null};
    try {
      const holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      const fresh = this.now() - Number(holder.at || 0) < 10 * 60 * 1000;
      return {...base, lockHeldBy: fresh ? (holder.pid ?? null) : null,
        lockStale: !fresh};
    } catch {
      return {...base, lockHeldBy: null};
    }
  }


  stop() { this.stopRequested = true; }
}

export {HeavyGate, acquireSingleFlight, DEFAULT_LIMITS as STUDIO_LIMITS};
export {randomUUID};
