


export const RECONCILE_DEFAULTS = {
  minAgeMs: 90_000,
  maxAgeMs: 6 * 3600_000,

  historyCount: 20,

  graceMs: 5_000,

  closedAfterMs: 60_000,

  maxPerRun: 20
};


export function messageText(payload) {
  const parts = Array.isArray(payload) ? payload : [];
  return parts
    .filter(part => part?.type === 'text' && part?.data?.text)
    .map(part => String(part.data.text))
    .join('')
    .trim();
}


export function normalizeText(value) {
  return String(value || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：“”‘’]/g, ch => ({ '，': ',', '。': '.', '！': '!', '？': '?', '、': ',', '；': ';', '：': ':', '“': '"', '”': '"', '‘': "'", '’': "'" }[ch] || ch))
    .toLowerCase();
}


export function historyMessages(data) {
  const list = Array.isArray(data?.messages) ? data.messages : [];
  return list.map(raw => ({
    id: String(raw?.message_id ?? raw?.messageId ?? ''),
    at: Number(raw?.time) > 0 ? Number(raw.time) * 1000 : Number(raw?.time ?? 0),
    user: String(raw?.sender?.user_id ?? raw?.user_id ?? ''),
    text: String(raw?.raw_message ?? raw?.message ?? raw?.text ?? '')
  })).filter(item => item.id || item.text);
}


export function matchSent(messages, { text = '', botQQ = '', sinceMs = 0, graceMs = RECONCILE_DEFAULTS.graceMs } = {}) {
  const want = normalizeText(text);
  if (!want) return null;
  for (const item of messages) {
    if (botQQ && item.user && item.user !== String(botQQ)) continue;
    const have = normalizeText(item.text);
    if (!have) continue;
    if (!have.includes(want)) continue;
    if (have.length > want.length * 2 + 12) continue;
    if (item.at && item.at < sinceMs - graceMs) continue;
    return item;
  }
  return null;
}


export async function reconcileDeliveries({ db = null, call = null, botQQ = '', now = Date.now(),
  audit = null, limits = RECONCILE_DEFAULTS, log = null } = {}) {
  const conf = { ...RECONCILE_DEFAULTS, ...(limits || {}) };
  const out = { at: Number(now), checked: 0, expired: 0, accepted: [], failed: [], unresolved: [], skipped: [] };
  if (!db || typeof call !== 'function') { out.skipped.push({ id: '', why: '没有数据库或通道' }); return out; }


  try {
    const swept = db.prepare(`UPDATE delivery_intents SET status='expired', error='RECONCILE_EXPIRED', updated_at=?
        WHERE status='uncertain' AND created_at<?`).run(Number(now), Number(now) - conf.maxAgeMs);
    out.expired = Number(swept?.changes || 0);
  } catch {                                     }
  let rows = [];
  try {
    rows = db.prepare(`SELECT id,chat,kind,created_at,data FROM delivery_intents
        WHERE status='uncertain' AND created_at<=? AND created_at>=?
        ORDER BY created_at ASC LIMIT ?`)
      .all(Number(now) - conf.minAgeMs, Number(now) - conf.maxAgeMs, Math.max(1, Number(conf.maxPerRun) || 20));
  } catch { out.skipped.push({ id: '', why: 'delivery_intents 不可读' }); return out; }

  for (const row of rows) {
    out.checked += 1;
    let payload = null;
    try { payload = JSON.parse(row.data || 'null'); } catch { payload = null; }
    const text = messageText(payload);
    if (!text) { out.skipped.push({ id: row.id, why: '这条没有正文（只有图/语音），对不上' }); continue; }
    const chat = String(row.chat || '');
    const since = Number(row.created_at) || 0;
    const params = chat.startsWith('private:')
      ? { user_id: Number(chat.slice('private:'.length)), count: conf.historyCount }
      : { group_id: Number(chat), count: conf.historyCount };
    const action = chat.startsWith('private:') ? 'get_friend_msg_history' : 'get_group_msg_history';
    let messages = [];
    try {
      messages = historyMessages(await call(action, params));
    } catch (error) {
      out.skipped.push({ id: row.id, why: `通道还没好：${String(error?.message || error).slice(0, 80)}` });
      continue;
    }
    const hit = matchSent(messages, { text, botQQ, sinceMs: since, graceMs: conf.graceMs });
    const stamp = Number(now);
    if (hit) {
      try {
        db.prepare(`UPDATE delivery_intents SET status='accepted',provider_message_id=?,error=?,updated_at=?,
            accepted_at=CASE WHEN accepted_at=0 THEN ? ELSE accepted_at END WHERE id=?`)
          .run(hit.id || '', 'RECONCILED_HIT', stamp, stamp, row.id);
      } catch {                 }
      out.accepted.push({ id: row.id, chat, messageId: hit.id });
      try { audit?.(chat, 'delivery_reconciled', { id: row.id, status: 'accepted', messageId: hit.id }); } catch {               }
      log?.(`对账命中 ${chat}｜${String(text).slice(0, 20)}｜message_id ${hit.id}`);
      continue;
    }

    const latest = messages.reduce((max, item) => Math.max(max, item.at || 0), 0);
    if (latest >= since + conf.closedAfterMs) {
      try {
        db.prepare(`UPDATE delivery_intents SET status='failed',error=?,updated_at=? WHERE id=?`)
          .run('RECONCILE_ABSENT', stamp, row.id);
      } catch {          }
      out.failed.push({ id: row.id, chat });
      try { audit?.(chat, 'delivery_reconciled', { id: row.id, status: 'failed', reason: 'RECONCILE_ABSENT' }); } catch {          }
      log?.(`对账判失 ${chat}｜${String(text).slice(0, 20)}｜历史里没有这条`);
      continue;
    }
    out.unresolved.push({ id: row.id, chat });
  }
  return out;
}
