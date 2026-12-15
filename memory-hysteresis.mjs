


export function topicTerms(text) {
  const words = String(text || '').toLowerCase().match(/[a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu) || [];
  return new Set(words.flatMap(w => /^[\p{Script=Han}]+$/u.test(w) && w.length > 2
    ? Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2)) : [w]));
}


export function topicOverlap(a, b) {
  const A = topicTerms(a), B = topicTerms(b);
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const t of A) if (B.has(t)) shared++;
  return shared / (A.size + B.size - shared);
}


export const REQUERY_REASONS = ['follow_up', 'evidence', 'correction', 'content_update', 'compaction', 'rotation'];


export function decide({ memory, activation, query = '', ordinal = 1, turnsSince = 0,
  stickyWindow = 3, cooldownTurns = 5, delayTurns = 2, topicFloor = 0.25 } = {}) {
  if (!memory?.id) return { inject: false, skip: true, reason: 'no_id', sticky: false };

  const version = Number(memory.updated_at || memory.updatedAt || 0) || 0;
  const active = (memory.status || 'active') === 'active';
  if (!active) return { inject: false, skip: true, reason: 'inactive', sticky: false };


  const versionChanged = !!activation && Number(activation.version) !== version;
  if (versionChanged) return { inject: true, sticky: false };

  const ord = Math.max(1, Number(ordinal) || 1);
  const delay = Math.max(0, Number(delayTurns) || 0);
  if (ord <= delay) return { inject: false, skip: true, reason: 'delay', sticky: false };


  if (!activation) return { inject: true, sticky: false };


  const sticky = topicOverlap(activation.lastQuery, query) >= (Number(topicFloor) || 0);
  const since = Math.max(0, Number(turnsSince) || 0);
  const inCooldown = since < Math.max(1, Number(cooldownTurns) || 5);
  return { inject: false, skip: true, reason: 'cooldown', sticky, turnsSince: since, inCooldown };
}


export function allowedRequery({ memory, activation, reason = '', turnsSince = Infinity, cooldownTurns = 5 } = {}) {
  if (!memory?.id) return false;
  if (!activation) return true;
  const version = Number(memory.updated_at || memory.updatedAt || 0) || 0;
  if (Number(activation.version) !== version) return true;
  if (REQUERY_REASONS.includes(reason)) return true;
  return turnsSince >= (Number(cooldownTurns) || 5);
}


export function withinSticky(turnsSince, stickyWindow = 3) {
  return turnsSince < Math.max(1, Number(stickyWindow) || 3);
}
