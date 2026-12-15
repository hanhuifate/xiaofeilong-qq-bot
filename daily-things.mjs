


const TZ_MS = 8 * 3600_000;
const DAY_MS = 24 * 3600_000;

export const MAX_THINGS = 3;

export const SMALL_KINDS = ['quip', 'caption', 'recall'];

export const AVOID_DAYS = 3;


export function dayKey(now = Date.now()) {
  return new Date(Number(now) + TZ_MS).toISOString().slice(0, 10);
}


export function dayEnd(now = Date.now()) {
  const day = dayKey(now);
  return Date.parse(`${day}T00:00:00Z`) - TZ_MS + DAY_MS;
}


function dayKeyOffset(now, days) {
  return dayKey(Number(now) + days * DAY_MS);
}


const QUIP_HINTS = ['笑', '哈', '草', '狗', '离谱', '绷', '救命', '绝了', '无语', '?', '？'];

function safe(db, sql, ...args) {
  try { return db.prepare(sql).all(...args); } catch { return []; }
}


export function pickQuip(db, { now = Date.now(), avoid = [] } = {}) {
  const from = Number(now) - 2 * DAY_MS;
  const rows = safe(db, `SELECT chat,user,text FROM chat_events
      WHERE role='user' AND at>=? AND at<=? AND length(text) BETWEEN 4 AND 40`, from, Number(now));
  let best = null;
  for (const row of rows) {
    const text = String(row.text || '').trim();
    if (!text || /^[\s\p{Emoji}\p{Punctuation}]+$/u.test(text)) continue;
    if (avoid.some(seen => seen && text.includes(seen))) continue;
    const hints = QUIP_HINTS.filter(h => text.includes(h)).length;
    if (!hints) continue;
    const score = hints * 3 + (text.length >= 6 && text.length <= 20 ? 2 : 0);
    if (!best || score > best.score) best = { text, score, chat: row.chat };
  }
  if (!best) return null;
  return {
    kind: 'quip',
    text: `昨天有人说「${best.text}」，这个梗可以今天找个机会接一下——不用硬塞，聊到相关的再说。`,
    reason: `取自 ${best.chat} 的聊天记录`
  };
}


export function pickCaption(db, { now = Date.now(), avoid = [] } = {}) {
  const from = Number(now) - 2 * DAY_MS;
  const rows = safe(db, `SELECT chat,hash,label,description,width,height FROM media_items
      WHERE saved=1 AND first_at>=? AND (description<>'' OR label<>'')
      ORDER BY first_at DESC LIMIT 20`, from);
  for (const row of rows) {
    const about = String(row.description || row.label || '').trim().slice(0, 60);
    if (!about) continue;
    if (avoid.some(seen => seen && about.includes(seen))) continue;
    return {
      kind: 'caption',
      text: `今天存了一张图：${about}。可以给它配句话——下次聊天顺口说出来，或者留着当表情配文。`,
      reason: `media_items ${String(row.hash || '').slice(0, 8)}`
    };
  }
  return null;
}


export function pickRecall(db, { now = Date.now(), avoid = [] } = {}) {
  const from = Number(now) - 84 * 3600_000;
  const to = Number(now) - 36 * 3600_000;
  const rows = safe(db, `SELECT chat,text FROM learned_memories
      WHERE at>=? AND at<=? AND status='active' AND (expires=0 OR expires>?)
      ORDER BY importance DESC, at DESC LIMIT 30`, from, to, Number(now));
  for (const row of rows) {

    const text = String(row.text || '').trim().replace(/[。！？!?.,，；;：:\s]+$/u, '');
    if (text.length < 6 || text.length > 80) continue;
    if (avoid.some(seen => seen && text.includes(seen))) continue;
    return {
      kind: 'recall',
      text: `前两天记着这件事：${text}。今天忽然想起来可以顺口提一句——不是汇报，是想起来了。`,
      reason: `learned_memories @${String(row.chat || '')}`
    };
  }
  return null;
}


export function recentTexts(ledger, { now = Date.now(), days = AVOID_DAYS } = {}) {
  const rows = (() => {
    try { return ledger?.list?.({ state: '', limit: 50, now }) || []; } catch { return []; }
  })();
  const from = Number(now) - days * DAY_MS;
  const out = [];
  for (const row of rows) {
    if (row?.kind !== 'small') continue;
    if (Number(row.at) && Number(row.at) < from) continue;
    const text = String(row.text || '');
    const quoted = text.match(/「([^」]{4,40})」/);
    const after = text.match(/记着这件事：([^。]{6,60})/);
    const piece = (quoted?.[1] || after?.[1] || '').trim();
    if (piece) out.push(piece);
  }
  return out;
}


export function planDay({ db = null, ledger = null, now = Date.now() } = {}) {
  const day = dayKey(now);
  const ends = dayEnd(now);
  const out = { day, created: [], skipped: [] };
  if (!db || !ledger || typeof ledger.add !== 'function') {
    out.skipped.push({ kind: 'all', why: '没有数据库或账本' });
    return out;
  }
  const avoid = recentTexts(ledger, { now });
  const pickers = { quip: pickQuip, caption: pickCaption, recall: pickRecall };

  const left = Math.max(0, ends - Number(now));
  const slots = [0.35, 0.6, 0.82].map(f => Math.round(Number(now) + f * left));
  SMALL_KINDS.forEach((kind, index) => {
    const id = `small-${day}-${kind}`;
    const exists = (() => {
      try { return !!db.prepare('SELECT id FROM self_intents WHERE id=?').get(id); } catch { return false; }
    })();
    if (exists) { out.skipped.push({ kind, why: '今天已经排过' }); return; }
    const found = pickers[kind](db, { now: Number(now), avoid });
    if (!found) { out.skipped.push({ kind, why: '没有可用的素材' }); return; }
    const key = ledger.add({
      id, kind: 'small', state: 'planned', text: found.text, source: `small:${kind}`,
      reason: found.reason, dueAt: slots[index], expiresAt: ends, at: Number(now)
    });
    if (key) out.created.push({ kind, id: key, text: found.text });
    else out.skipped.push({ kind, why: '记账失败' });
  });
  return out;
}


export function describe(report = {}) {
  const created = Array.isArray(report.created) ? report.created.length : 0;
  if (!created) {
    const why = (report.skipped || []).map(s => s.why).filter(Boolean)[0] || '没有素材';
    return `今天没排小事（${why}）`;
  }
  return `今天排了 ${created} 件小事：${report.created.map(c => c.kind).join('、')}`;
}


export const SMALL_THINGS_NOTE = '那三件小事（接个梗、给图配句话、想起前两天的事）只是给这一天添点颜色，做不做都行；'
  + '同一天里最多提一件，提过就别再提，也不要把"记得的小事"变成新的汇报任务。';
