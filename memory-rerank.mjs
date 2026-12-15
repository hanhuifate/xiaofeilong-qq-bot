import { PROTECTED_KINDS } from './memory-score.mjs';


const unit = x => { const n = Number(x); return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0; };


export function effectiveHalfLifeDays(memory, { baseHalfLifeDays = 30 } = {}) {
  const base = Math.max(1, Number(baseHalfLifeDays) || 30);
  if (PROTECTED_KINDS.includes(String(memory?.kind || ''))) return base;
  return base * (1 + 2 * unit(memory?.importance ?? 0));
}


export function recencyOf(updatedAt, { now = Date.now(), halfLifeDays = 30 } = {}) {
  const age = Math.max(0, (Number(now) - Number(updatedAt || 0)) / 86400000);
  const half = Math.max(1, Number(halfLifeDays) || 30);
  return Math.pow(0.5, age / half);
}


export function activationOf(memory, { now = Date.now() } = {}) {
  const used = Number(memory?.last_used ?? memory?.lastUsed ?? 0);
  return used > 0 ? unit(memory?.activation) * recencyOf(used, {now, halfLifeDays: 7}) : 0;
}


export function relevanceOf(similarity, fusion) {
  if (similarity !== null && similarity !== undefined && Number.isFinite(Number(similarity))) return unit(Number(similarity));
  if (fusion !== null && fusion !== undefined && Number.isFinite(Number(fusion))) return unit(Number(fusion));
  return 0;
}


export function isRankable(memory) {
  if (!memory) return false;
  const status = String(memory.status || 'active');
  return status === 'active';
}


export function scoreMemory(memory, { now = Date.now(), halfLifeDays = 30,
  weights = { importance: 0.3, recency: 0.3, relevance: 0.4 } } = {}) {
  const w = { importance: 0.3, recency: 0.3, relevance: 0.4, ...weights };
  const imp = unit(memory?.importance ?? 0);

  const half = effectiveHalfLifeDays(memory, { baseHalfLifeDays: halfLifeDays });
  const rec = recencyOf(memory?.updated_at ?? memory?.updatedAt ?? 0, { now, halfLifeDays: half });
  const rel = relevanceOf(memory?.similarity, memory?.fusion);
  return unit(imp) * w.importance + rec * w.recency + rel * w.relevance
    + 0.1 * activationOf(memory, {now});
}


export function rerank(candidates = [], { now = Date.now(), halfLifeDays = 30,
  weights, includeWeak = false, limit = 10 } = {}) {
  const rows = (candidates || []).map(memory => {
    const rankable = isRankable(memory) || includeWeak;
    return {
      memory,
      rankable,
      score: rankable ? scoreMemory(memory, { now, halfLifeDays, weights }) : -Infinity
    };
  });
  return rows
    .filter(x => x.rankable)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(100, Number(limit) || 10)))
    .map(x => ({ ...x.memory, _score: Number(x.score.toFixed(5)),
      _recency: Number(recencyOf(x.memory.updated_at ?? x.memory.updatedAt ?? 0,
        { now, halfLifeDays: effectiveHalfLifeDays(x.memory, { baseHalfLifeDays: halfLifeDays }) }).toFixed(5)) }));
}


export function stableKey(memory, index) {
  return `${-(Number(memory?.updated_at ?? memory?.updatedAt ?? 0) || 0)}:${index}`;
}
