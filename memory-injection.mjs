import { createHash } from 'node:crypto';


export const countMemory = ({ max = 5 } = {}) => Math.max(1, Math.min(10, Number(max) || 5));


export function memoryVersion(memory) {
  if (!memory?.id) return '';
  return createHash('sha256')
    .update([String(memory.id), String(memory.text || ''), String(memory.updatedAt || memory.updated_at || 0),
      String(memory.status || 'active')].join('\0'))
    .digest('hex')
    .slice(0, 16);
}

export class InjectionLedger {
  constructor({ now = Date.now } = {}) {
    this.now = now;

    this.threads = new Map();
  }

  reset(threadId) { this.threads.delete(String(threadId)); }

  seen(threadId) { return this.threads.get(String(threadId)) || new Map(); }


  plan({ threadId, candidates = [], max = 5, budgetChars = 600 } = {}) {
    const key = String(threadId || '');
    const seen = this.seen(key);
    const limit = countMemory({ max });
    const inject = [], skip = [], retire = [];
    let chars = 0;

    for (const memory of candidates) {
      if (!memory?.id) continue;
      const version = memoryVersion(memory);
      const active = (memory.status || 'active') === 'active';
      if (!active) {
        if (seen.has(memory.id)) retire.push({ id: memory.id, reason: memory.status || 'inactive' });
        continue;
      }
      if (seen.get(memory.id) === version) { skip.push(memory.id); continue; }
      if (inject.length >= limit) continue;
      const cost = String(memory.text || '').length;


      if (inject.length && chars + cost > budgetChars) continue;
      chars += cost;
      inject.push({ ...memory, version });
    }
    return { inject, skip, retire };
  }


  mark(threadId, injected = []) {
    const key = String(threadId || '');
    const seen = this.seen(key);
    for (const memory of injected) if (memory?.id) seen.set(memory.id, memory.version || memoryVersion(memory));
    this.threads.set(key, seen);
    return seen.size;
  }


  forget(memoryId) {
    for (const seen of this.threads.values()) seen.delete(String(memoryId));
  }

  stats() {
    const threads = [...this.threads.values()];
    return { threads: threads.length, entries: threads.reduce((n, m) => n + m.size, 0) };
  }
}
