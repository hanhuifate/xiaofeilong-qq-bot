


export const SUBSTITUTE_TEXT = '刚才没接上，等会儿再问我一下吧。';
export const VISION_SUBSTITUTE_TEXT = '当前这个模型看不了图片，图里的字我也没读出来。换回能看图的模型，或者把图里的字打给我。';


export const NOTICE_TTL_MS = 30 * 60_000;


export const RETRY_DELAY_MS = 90_000;


export const RETRY_TTL_MS = 20 * 60_000;


export function substituteTextFor(error) {
  return String(error || '') === 'MODEL_VISION_UNAVAILABLE' ? VISION_SUBSTITUTE_TEXT : SUBSTITUTE_TEXT;
}


export function noteFailure(state = {}, {
  question = '', error = '', said = '', messageId = '', userId = '',
  now = Date.now(), retryDelayMs = RETRY_DELAY_MS, retryTtlMs = RETRY_TTL_MS,


  schedule = true
} = {}) {
  const next = { ...state, substitute: {
    at: now,
    question: String(question || '').slice(-600),
    error: String(error || '').slice(0, 200),
    said: String(said || '').slice(0, 200)
  } };
  const asked = String(question || '').trim();
  if (!asked || !schedule) return next;
  const current = state.followup;
  const pending = current && ['pending', 'queued', 'running'].includes(current.status);


  if (pending && current.kind !== 'retry') return next;
  const dueAt = now + Math.max(30_000, Number(retryDelayMs) || RETRY_DELAY_MS);
  const expiresAt = dueAt + Math.max(60_000, Number(retryTtlMs) || RETRY_TTL_MS);
  next.followup = {
    id: `retry:${now}`,
    kind: 'retry',
    status: 'pending',
    createdAt: now,
    dueAt,
    expiresAt,

    sourceId: messageId ? `retry:${messageId}` : `retry:${now}`,
    userId: String(userId || ''),
    topic: asked.slice(-300),
    attempts: Number(current?.attempts) || 0,
    leaseUntil: 0
  };
  next.followupAt = dueAt;
  next.followupTopic = asked.slice(-300);
  return next;
}


export function clearFailure(state = {}) {
  if (!state.substitute) return state;
  return { ...state, substitute: null };
}


export function substituteNotice(state = {}, { now = Date.now(), ttlMs = NOTICE_TTL_MS } = {}) {
  const note = state?.substitute;
  if (!note || !note.at) return null;
  if (now - note.at > ttlMs) return null;
  const said = note.said || '';
  return {
    at: new Date(note.at).toISOString(),
    asked: note.question || '',
    error: note.error || '',
    said,


    note: said
      ? '上一轮没跑完，`said` 那句是宿主替你发出去的占位，不是你写的话。'
        + '你现在知道了：可以补一句真话（比如说明刚才没跑完、现在重新回答），'
        + '也可以什么都不说，但别把 `said` 当成自己的表态，也别怪主人"突然问这个"。'
      : '上一轮没跑完，你一个字也没发出去——对方那边只看到沉默，没有看到任何替你说的话。'
        + '如果那件事还需要交代，就自己补一句；不需要就让它过去。'
  };
}
