


const SENDABLE = new Set(['started', 'waiting']);
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const PROGRESS = /^progress(?::.+)?$/;

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function createTaskPulse({
  heartbeatAfterMs = 45_000,
  heartbeatIntervalMs = 120_000,
  minGapMs = 8_000,
  now = () => Date.now(),
} = {}) {
  const entries = new Map();
  const heartbeatAfter = positive(heartbeatAfterMs, 45_000);
  const heartbeatInterval = positive(heartbeatIntervalMs, 120_000);
  const minimumGap = positive(minGapMs, 8_000);

  function plan({taskKey, state, now: suppliedNow, force = false} = {}) {
    const key = String(taskKey || '').trim();
    const next = String(state || '').trim();
    if (!key || (!SENDABLE.has(next) && !TERMINAL.has(next) && !PROGRESS.test(next))) {
      return {send: false, reason: 'invalid'};
    }

    const at = Number.isFinite(Number(suppliedNow)) ? Number(suppliedNow) : now();
    const prior = entries.get(key);
    if (!prior) {
      entries.set(key, {
        lastState: next,
        lastSentState: next,
        lastSentAt: at,
        heartbeatUsed: false,
        terminal: TERMINAL.has(next),
      });
      return {send: true, reason: next === 'waiting' ? 'waiting' : TERMINAL.has(next) ? next : 'started'};
    }

    if (prior.terminal) {
      return {send: false, reason: next === prior.lastState ? 'duplicate' : 'terminal'};
    }
    if (next === prior.lastSentState || next === prior.lastState) {
      const idle = Math.max(0, at - prior.lastSentAt);
      if (TERMINAL.has(next)) {
        return {send: false, reason: 'duplicate'};
      }
      if (!prior.heartbeatUsed && idle >= heartbeatAfter) {
        prior.heartbeatUsed = true;
        prior.lastSentAt = at;
        prior.lastState = `${next}:heartbeat`;
        prior.lastSentState = next;
        return {send: true, reason: 'heartbeat'};
      }
      return {send: false, reason: prior.heartbeatUsed ? 'heartbeat_used' : 'duplicate'};
    }

    if (TERMINAL.has(next)) {
      prior.lastState = next;
      prior.lastSentState = next;
      prior.lastSentAt = at;
      prior.terminal = true;
      return {send: true, reason: next};
    }

    const gap = Math.max(0, at - prior.lastSentAt);
    if (!force && gap < minimumGap) {
      return {send: false, reason: 'too_soon'};
    }

    prior.lastState = next;
    prior.lastSentState = next;
    prior.lastSentAt = at;
    prior.heartbeatUsed = false;
    if (next === 'waiting') prior.terminal = true;
    return {send: true, reason: next === 'waiting' ? 'waiting' : 'progress'};
  }

  function forget(taskKey) {
    return entries.delete(String(taskKey || '').trim());
  }

  function inspect(taskKey) {
    const value = entries.get(String(taskKey || '').trim());
    return value ? {...value} : null;
  }

  return {plan, forget, inspect, heartbeatIntervalMs: heartbeatInterval};
}
