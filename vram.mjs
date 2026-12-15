import { execFileSync } from 'node:child_process';


export function readGpuMemory() {
  try {
    const out = execFileSync('nvidia-smi',
      ['--query-gpu=memory.total,memory.used', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const line = String(out || '').trim().split('\n')[0] || '';
    const [total, used] = line.split(',').map(x => Number(String(x).trim()));
    if (!Number.isFinite(total) || !Number.isFinite(used) || total <= 0) return null;
    return { totalMiB: total, usedMiB: used, freeMiB: Math.max(0, total - used) };
  } catch {

    return null;
  }
}


export class VramGate {
  constructor({ read = readGpuMemory, needMiB = 6400, headroomMiB = 800, allowUnknown = true,
    ttlMs = 15000, now = Date.now } = {}) {
    this.read = read;
    this.needMiB = Math.max(0, Number(needMiB) || 0);
    this.headroomMiB = Math.max(0, Number(headroomMiB) || 0);
    this.allowUnknown = allowUnknown !== false;
    this.ttlMs = Math.max(0, Number(ttlMs) || 0);
    this.now = now;
    this.cached = null;
    this.at = 0;
  }

  snapshot() {
    if (this.cached && this.now() - this.at < this.ttlMs) return this.cached;
    let value = null;
    try { value = this.read(); } catch { value = null; }
    this.cached = value;
    this.at = this.now();
    return value;
  }
  reset() { this.cached = null; this.at = 0; }


  check() {
    const mem = this.snapshot();
    if (!mem) {
      return this.allowUnknown
        ? { ok: true, unknown: true, note: '读不到显存，按可用处理' }
        : { ok: false, code: 'HEAR_VRAM_UNKNOWN' };
    }
    const required = this.needMiB + this.headroomMiB;
    if (mem.freeMiB < required) {
      return { ok: false, code: 'HEAR_NO_VRAM', freeMiB: mem.freeMiB, needMiB: required,
        totalMiB: mem.totalMiB, usedMiB: mem.usedMiB };
    }
    return { ok: true, freeMiB: mem.freeMiB, needMiB: required, totalMiB: mem.totalMiB };
  }
}
