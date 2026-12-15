


const ENDPOINT = 'https://api.bilibili.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const ORIGIN = 'https://www.bilibili.com';


const EXPLAINED = {
  '-101': 'B站登录已失效，需要主人重新扫码登录',
  '-111': '登录凭据里的 csrf 无效，需要重新登录',
  '-400': 'B站拒绝了这次请求',
  '-403': 'B站没有授权这次操作',
  '-404': '视频不存在或已经被删除',
  '-412': '被 B站风控拦了，过一会儿再试',
  '65004': '取消点赞失败',
  '65005': '稿件不可用',
  '65006': '这个视频已经点过赞了',
  '34002': '不能给自己的稿件投币',
  '34003': '稿件不可用，投币失败',
  '34004': '投币数超过上限',
  '34005': '投币失败',
  '11001': '收藏失败',
  '12002': '评论区暂时不可用'
};


export const DEFAULT_LIMITS = {
  like: { day: 30, hour: 6 },
  coin: { day: 2 },
  favorite: { day: 10 },


  comment: { cooldownMs: 0 }
};

const LABEL = { like: '点赞', coin: '投币', favorite: '收藏', comment: '评论' };


export function csrfFromCookie(cookie) {
  const hit = String(cookie || '').match(/(?:^|;\s*)bili_jct=([^;]+)/);
  return hit ? hit[1] : '';
}

export function midFromCookie(cookie) {
  const hit = String(cookie || '').match(/(?:^|;\s*)DedeUserID=([^;]+)/);
  return hit ? hit[1] : '';
}


export function checkCommentText(raw, { blockedWords = [] } = {}) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, reason: '评论是空的' };

  if (Array.from(text).length > 800) return { ok: false, reason: '评论太长，控制在 800 字以内' };
  if (/(?:password|passwd|密码|token|cookie|SESSDATA|bili_jct)/i.test(text)) {
    return { ok: false, reason: '评论里不能出现凭据类内容' };
  }
  if (/(?:加我|私聊我|联系方式|加个微信|加微信|加\s*qq|联系\s*qq|qq\s*[:：]?\s*\d{5,}|vx|v信)/i.test(text)) {
    return { ok: false, reason: '评论里不要留联系方式' };
  }
  const blocked = blockedWords.map(word => String(word || '').trim()).filter(Boolean)
    .find(word => text.includes(word));
  if (blocked) return { ok: false, reason: '这条评论包含被禁止的词：' + blocked };
  return { ok: true, text };
}

export class BiliActions {


  constructor({ auth = null, fetch: request = globalThis.fetch, now = Date.now, timeoutMs = 8000, dmTimeoutMs = 20000 } = {}) {
    this.auth = auth;
    this.fetch = request;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.dmTimeoutMs = Math.max(timeoutMs, Number(dmTimeoutMs) || 20000);
  }

  cookie() {
    return String(this.auth?.cookieHeader?.() || '');
  }


  async #post(path, params) {
    const cookie = this.cookie();
    if (!cookie) throw Error('BILI_NOT_LOGGED_IN');
    const csrf = csrfFromCookie(cookie);
    if (!csrf) throw Error('BILI_CSRF_MISSING');
    const body = new URLSearchParams({ ...params, csrf });
    const response = await this.fetch(ENDPOINT + path, {
      method: 'POST',
      headers: {
        'User-Agent': UA, Referer: ORIGIN + '/', Origin: ORIGIN, Cookie: cookie,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString(),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (!response.ok) throw Error('BILI_HTTP_' + response.status);
    const value = await response.json().catch(() => ({}));
    if (Number(value?.code) !== 0) {
      const code = String(value?.code ?? 'UNKNOWN');
      const message = EXPLAINED[code] || String(value?.message || 'B站没有说明原因');
      throw Error('BILI_' + code + ': ' + message);
    }
    return value?.data ?? {};
  }

  async #get(path, params = {}) {
    const cookie = this.cookie();
    if (!cookie) throw Error('BILI_NOT_LOGGED_IN');
    const query = new URLSearchParams(params).toString();
    const response = await this.fetch(ENDPOINT + path + (query ? '?' + query : ''), {
      headers: { 'User-Agent': UA, Referer: ORIGIN + '/', Cookie: cookie },
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (!response.ok) throw Error('BILI_HTTP_' + response.status);
    const value = await response.json().catch(() => ({}));
    if (Number(value?.code) !== 0) {
      const code = String(value?.code ?? 'UNKNOWN');
      throw Error('BILI_' + code + ': ' + (EXPLAINED[code] || String(value?.message || 'B站没有说明原因')));
    }
    return value?.data ?? {};
  }


  async like(bvid, { undo = false } = {}) {
    return this.#post('/x/web-interface/archive/like', { bvid: String(bvid), like: undo ? '2' : '1' });
  }

  async coin(bvid, { count = 1, alsoLike = false } = {}) {
    return this.#post('/x/web-interface/coin/add', {
      bvid: String(bvid), multiply: String(Math.max(1, Math.min(2, Number(count) || 1))),
      select_like: alsoLike ? '1' : '0'
    });
  }


  async folders() {
    const mid = midFromCookie(this.cookie());
    if (!mid) throw Error('BILI_NOT_LOGGED_IN');
    const data = await this.#get('/x/v3/fav/folder/created/list-all', { up_mid: mid });
    return (data?.list || []).map(x => ({ id: String(x.id), name: String(x.title || ''), count: Number(x.media_count) || 0 }));
  }


  async favorite(aid, { folderId, undo = false } = {}) {
    const id = String(folderId || '');
    if (!id) throw Error('BILI_FAV_FOLDER_REQUIRED');
    const params = { rid: String(aid), type: '2' };
    if (undo) params.del_media_ids = id; else params.add_media_ids = id;
    return this.#post('/x/v3/fav/resource/deal', params);
  }

  async comment(aid, message, { root = '', parent = '', mentions = null } = {}) {
    const params = { oid: String(aid), type: '1', message: String(message), plat: '1' };
    const rootId = String(root || ''), parentId = String(parent || '');

    if (/^\d+$/.test(rootId) && rootId !== '0') params.root = rootId;
    if (/^\d+$/.test(parentId) && parentId !== '0') params.parent = parentId;
    if(mentions&&Object.keys(mentions).length)params.at_name_to_mid=JSON.stringify(mentions);
    const data = await this.#post('/x/v2/reply/add', params);
    return { rpid: String(data?.rpid_str || data?.rpid || ''), reply: data?.reply || null };
  }


  async dm(talkerId, text) {
    const cookie = this.cookie();
    if (!cookie) throw Error('BILI_NOT_LOGGED_IN');
    const csrf = csrfFromCookie(cookie);
    if (!csrf) throw Error('BILI_CSRF_MISSING');
    const body = new URLSearchParams({
      'msg[sender_uid]': midFromCookie(cookie) || '',
      'msg[receiver_id]': String(talkerId),
      'msg[receiver_type]': '1',
      'msg[msg_type]': '1',
      'msg[msg_status]': '0',
      'msg[content]': JSON.stringify({ content: String(text) }),
      'msg[timestamp]': String(Math.floor(this.now() / 1000)),
      'msg[new_face_version]': '0',
      'msg[dev_id]': 'DFL-' + String(talkerId).slice(-4) + '-' + String(Math.abs(Number(this.now())) % 100000),
      'build': '0',
      'mobi_app': 'web',
      csrf,
      csrf_token: csrf
    });
    const response = await this.fetch('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg', {
      method: 'POST',
      headers: {
        'User-Agent': UA, Referer: 'https://message.bilibili.com/', Origin: 'https://message.bilibili.com',
        Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString(),
      signal: AbortSignal.timeout(this.dmTimeoutMs)
    });
    if (!response.ok) throw Error('BILI_HTTP_' + response.status);
    const value = await response.json().catch(() => ({}));
    if (Number(value?.code) !== 0) {
      const code = String(value?.code ?? 'UNKNOWN');
      throw Error('BILI_' + code + ': ' + (EXPLAINED[code] || String(value?.message || value?.msg || 'B站没有说明原因')));
    }
    return { msg_key: String(value?.data?.msg_key ?? ''), msg_seqno: Number(value?.data?.msg_seqno) || 0,
      data: value?.data ?? {} };
  }
}

export class BiliInteract {
  constructor({ auth, client, store = null, recorder = null, budget = null, fetch, now = Date.now, limits = {}, blockedWords = [], timeoutMs = 8000, onLiked = null } = {}) {
    this.auth = auth || null;
    this.client = client || null;
    this.store = store;


    this.budget = budget;

    this.recorder = recorder;


    this.onLiked = typeof onLiked === 'function' ? onLiked : null;
    this.now = now;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.blockedWords = blockedWords;
    this.actions = new BiliActions({ auth, fetch, now, timeoutMs });
    this.pending = new Map();
  }


  async #afterLiked({ bvid, title, kind = 'like', source = '', reason = '', chat = '' }) {
    if (!this.onLiked) return null;
    try {
      return await this.onLiked({ bvid, title, kind, source, reason, chat });
    } catch (error) {
      try {
        this.recorder?.recordAction?.({ bvid, kind: 'frame-intake', state: 'failed',
          reason: String(error?.message || error).slice(0, 120), source, chat });
      } catch {                     }
      return null;
    }
  }


  #dayStart() {
    const offset = 8 * 3600000;
    const shifted = this.now() + offset;
    return shifted - (shifted % 86400000) - offset;
  }


  #serialize(job) {
    this._chain = (this._chain || Promise.resolve()).then(job, job);
    const run = this._chain;
    this._chain = run.catch(() => {});
    return run;
  }


  static isUncertain(error) {
    return /abort|timeout|timed out|ETIMEDOUT|ECONNRESET|socket hang up|UND_ERR|fetch failed/i
      .test(String(error?.message || error || ''));
  }

  #rows(kind) {
    try { return this.store?.activity?.({ limit: 200, kind }) || []; } catch { return []; }
  }

  #usedToday(kind) {
    const since = this.#dayStart();
    return this.#rows(kind).filter(row => Number(row.at) >= since).length;
  }

  #usedLastHour(kind) {
    const since = this.now() - 3600000;
    return this.#rows(kind).filter(row => Number(row.at) >= since).length;
  }

  #budget(kind, wanted = 1) {
    const limit = this.limits[kind] || {};
    if (limit.day) {
      const used = this.#usedToday(kind);
      const remaining = limit.day - used;
      if (remaining <= 0) throw Error(`今天${LABEL[kind] || kind}已经到上限（${limit.day} 次）了，明天再说`);
      if (wanted > remaining) return remaining;
    }
    if (limit.hour && this.#usedLastHour(kind) >= limit.hour) {
      throw Error(`这一小时${LABEL[kind] || kind}太频繁了，等会儿再弄`);
    }
    return wanted;
  }

  async #video(bvid) {
    if (!this.client) throw Error('BILI_CLIENT_UNAVAILABLE');
    const client=typeof this.client==='function'?this.client():this.client;
    return client.video({ bvid });
  }

  #log(kind, { bvid = '', title = '', ok = true, detail = '', chat = '', source = '', reason = '' } = {}) {


    const from = String(source || '') || 'chat';
    try {
      this.store?.logActivity?.({ kind, bvid, title, ok, detail, chat, source: from, resultCount: ok ? 1 : 0 });
    } catch {                                                                                    }
    try {

      this.recorder?.recordAction?.({ bvid, kind, state: ok ? 'ok' : 'failed',
        reason: String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 160),
        source: from, chat, detail: String(detail || '').slice(0, 200) });
    } catch {                         }
  }


  async call({ operation, bvid, count, folderId, text, confirm, publish, chat, source = '', reason = '', root = '', parent = '', mention = null } = {}) {
    const op = String(operation || '').trim();
    const id = String(bvid || '').trim();
    if (!/^BV[0-9A-Za-z]{10}$/.test(id)) throw Error('BILI_BVID_INVALID');
    const from = String(source || '') || 'chat';
    if (op === 'comment') return this.comment({ bvid: id, text, confirm, publish, chat, source: from, reason,
      root, parent, mention });
    if (op === 'like' || op === 'unlike') return this.like({ bvid: id, undo: op === 'unlike', chat, source: from, reason });
    if (op === 'coin') return this.coin({ bvid: id, count, chat, source: from, reason });
    if (op === 'favorite' || op === 'unfavorite') return this.favorite({ bvid: id, folderId, undo: op === 'unfavorite', chat, source: from, reason });
    throw Error('BILI_OPERATION_UNKNOWN');
  }

  async like({ bvid, undo = false, chat = '', source = '', reason = '' } = {}) {
    return this.#serialize(async () => {
      if (!undo) this.#budget('like');
      const video = await this.#video(bvid);
      const kind = undo ? 'unlike' : 'like';
      try {
        await this.actions.like(bvid, { undo });
        this.#log(kind, { bvid, title: String(video?.title || ''), chat, source, reason,
          detail: undo ? '取消点赞' : '已点赞' });


        const intake = undo ? null : await this.#afterLiked({ bvid, title: String(video?.title || ''),
          kind: 'like', source, reason, chat });
        return {
          state: 'ok', operation: kind, bvid, title: String(video?.title || ''),
          intake: intake ? {added: intake.addedCount || 0, deduped: intake.dedupedCount || 0,
            note: intake.note || ''} : null,
          notice: undo ? '已经把赞取消了。' : '真的点过赞了，可以照实说。'
            + (intake?.addedCount ? `\n顺手把这一期里最好看的 ${intake.addedCount} 帧收进了素材库（标了"精选"）。` : '')
        };
      } catch (error) {
        return this.#uncertain('like', kind, bvid, video, chat, error, source);
      }
    });
  }


  async coin({ bvid, count = 1, chat = '', source = '', reason = '' } = {}) {
    return this.#serialize(async () => {
      const requested = Math.max(1, Math.min(2, Number(count) || 1));
      this.#budget('coin');
      const cap = Number(this.limits.coin?.day) || 2;
      const remaining = Math.max(0, cap - this.#usedToday('coin'));
      if (remaining < 1) throw Error('今天投币已经到上限（2 枚）了，明天再说');
      const video = await this.#video(bvid);
      try {
        await this.actions.coin(bvid, { count: 1 });
        this.#log('coin', { bvid, title: String(video?.title || ''), chat, source, reason, detail: '投了 1 枚硬币' });

        const intake = await this.#afterLiked({ bvid, title: String(video?.title || ''),
          kind: 'coin', source, reason, chat });
        return {
          state: 'ok', operation: 'coin', bvid, title: String(video?.title || ''), count: 1,
          intake: intake ? {added: intake.addedCount || 0, deduped: intake.dedupedCount || 0,
            note: intake.note || ''} : null,
          notice: `真的投了 1 枚硬币。投币固定一次一枚，${requested > 1 ? '即使你说两枚也只投一枚，' : ''}今天还剩 ${Math.max(0, remaining - 1)} 枚。`
            + (intake?.addedCount ? `\n顺手把这一期里最好看的 ${intake.addedCount} 帧收进了素材库（标了"精选"）。` : '')
        };
      } catch (error) {
        return this.#uncertain('coin', 'coin', bvid, video, chat, error, source);
      }
    });
  }

  async favorite({ bvid, folderId = '', undo = false, chat = '', source = '', reason = '' } = {}) {
    return this.#serialize(async () => {
      if (!undo) this.#budget('favorite');
      const video = await this.#video(bvid);
      const aid = String(video?.aid || '');
      if (!aid) throw Error('BILI_AID_MISSING');
      let folder = String(folderId || '');
      if (!folder) {
        const folders = await this.actions.folders();
        folder = folders[0]?.id || '';
      }
      if (!folder) throw Error('BILI_FAV_FOLDER_MISSING');
      const kind = undo ? 'unfavorite' : 'favorite';
      try {
        await this.actions.favorite(aid, { folderId: folder, undo });
        this.#log(kind, { bvid, title: String(video?.title || ''), chat, source, reason,
          detail: undo ? '已取消收藏' : '已收藏' });

        const intake = undo ? null : await this.#afterLiked({ bvid, title: String(video?.title || ''),
          kind: 'favorite', source, reason, chat });
        return {
          state: 'ok', operation: kind, bvid, title: String(video?.title || ''), folderId: folder,
          intake: intake ? {added: intake.addedCount || 0, deduped: intake.dedupedCount || 0,
            note: intake.note || ''} : null,
          notice: undo ? '已经从收藏夹里拿掉了。' : '真的收进收藏夹了。'
            + (intake?.addedCount ? `\n顺手把这一期里最好看的 ${intake.addedCount} 帧收进了素材库（标了"精选"）。` : '')
        };
      } catch (error) {
        return this.#uncertain('favorite', kind, bvid, video, chat, error, source);
      }
    });
  }


  #uncertain(budgetKind, logKind, bvid, video, chat, error, source = '') {
    const title = String(video?.title || '');
    if (BiliInteract.isUncertain(error)) {
      this.#log(logKind, { bvid, title, chat, source, ok: false, detail: '结果未知：请求可能已经送达' });
      return {
        state: 'unknown', operation: logKind, bvid, title,
        notice: '这次没收到 B站的回执，可能成功了也可能没成功。先用 bili_history 查一下这条记录，再决定要不要重来；不要直接再发一次。'
      };
    }
    this.#log(logKind, { bvid, title, chat, source, ok: false, detail: String(error.message || error) });
    throw error;
  }


  async comment({ bvid, text = '', confirm = '', publish = false, chat = '', source = '', reason = '', root = '', parent = '', mention = null } = {}) {
    const token = String(confirm || '').trim();
    if (token) {
      const draft = this.pending.get(token);
      if (!draft) throw Error('这条评论的确认已经失效了，重新拟一遍草稿');
      if (draft.bvid !== bvid) { this.pending.delete(token); throw Error('草稿和视频对不上，重新拟一遍'); }
      if (draft.expires < this.now()) { this.pending.delete(token); throw Error('草稿超过十分钟没确认，已经作废'); }
      this.pending.delete(token);
      return this.#serialize(() => this.#publish({ bvid, aid: draft.aid, title: draft.title, text: draft.text, chat, source, reason, root: draft.root || '', parent: draft.parent || '', mention: draft.mention || null }));
    }

    const checked = checkCommentText(text, { blockedWords: this.blockedWords });
    if (!checked.ok) throw Error('BILI_COMMENT_REJECTED: ' + checked.reason);

    const isReply = /^\d+$/.test(String(root)) && String(root) !== '0';
    if (publish === true) {
      return this.#serialize(async () => {
        if (!isReply) this.#checkCommentWindow(bvid);
        this.#budget('comment');
        const video = await this.#video(bvid);
        const aid = String(video?.aid || '');
        if (!aid) throw Error('BILI_AID_MISSING');
        return this.#publish({ bvid, aid, title: String(video?.title || ''), text: checked.text, chat, source, reason, root, parent, mention });
      });
    }


    if (!isReply) this.#checkCommentWindow(bvid);
    this.#budget('comment');
    const video = await this.#video(bvid);
    const aid = String(video?.aid || '');
    if (!aid) throw Error('BILI_AID_MISSING');
    const id = Math.random().toString(16).slice(2, 10) + Math.random().toString(16).slice(2, 10);
    this.pending.set(id, {
      bvid, aid, title: String(video?.title || ''), root: String(root || ''), parent: String(parent || ''),
      mention: mention && mention.mid ? { mid: String(mention.mid), name: String(mention.name || '') } : null,
      text: checked.text, expires: this.now() + 10 * 60000
    });
    if (this.pending.size > 20) this.pending.delete(this.pending.keys().next().value);
    return {
      state: 'draft', operation: 'comment', bvid, title: String(video?.title || ''),
      token: id, text: checked.text, expiresInSeconds: 600,
      notice: '这还只是草稿，没有发到 B站。如果你想现在就发，用 publish=true 再调一次；如果是替别人拟的，把内容念给对方听再确认。'
    };
  }


  #checkCommentWindow(bvid) {
    const limit = this.limits.comment || {};
    if (limit.cooldownMs) {
      const last = this.#rows('comment').find(row => Number(row.at));
      if (last && this.now() - Number(last.at) < limit.cooldownMs) {
        const wait = Math.ceil((limit.cooldownMs - (this.now() - Number(last.at))) / 60000);
        throw Error(`刚评论过，隔 ${Math.max(1, wait)} 分钟再说`);
      }
    }
    if (this.#rows('comment').some(row => row.bvid === bvid)) {
      throw Error('这个视频已经评论过了，不要重复刷');
    }
  }

  async #publish({ bvid, aid, title, text, chat, source = '', reason = '', root = '', parent = '', mention = null }) {
    const isReply = /^\d+$/.test(String(root)) && String(root) !== '0';

    const kind = isReply ? 'comment_reply' : 'comment';
    const target = isReply ? `${bvid}#${root}/${parent || root}` : bvid;
    const reservation = this.budget
      ? this.budget.reserve({ kind, target, text, source, root, parent })
      : { ok: true, reservation: { id: '' } };
    if (!reservation.ok) return { state: 'blocked', operation: 'comment', bvid, code: reservation.code,
      message: reservation.message || '这条先发不出去，等条件满足再说。' };
    const id = reservation.reservation.id;
    try {

      const posted = await this.actions.comment(aid, text, { root, parent,
        mentions: mention?.mid ? { [mention.name]: String(mention.mid) } : null });
      if (!String(posted?.rpid || '').trim()) {
        this.budget?.markUnknown(id, 'BILI_EMPTY_RECEIPT');
        return {state:'unknown',operation:'comment',bvid,title,code:'BILI_EMPTY_RECEIPT',
          notice:'B站没有返回评论回执，这条可能已发出。先核实，不要重发。'};
      }
      this.budget?.markSent(id, String(posted?.rpid || ''));
      this.#log(kind === 'comment_reply' ? 'comment_reply' : 'comment', { bvid, title, chat, source, reason, detail: text });
      return {
        state: 'posted', operation: 'comment', bvid, title, rpid: posted.rpid, text, pool: isReply ? 'reply' : 'top_level',
        notice: isReply
          ? '回复已经落到那条评论下面了。只有现在才能说"我回了"，不要再多发一条同样的。'
          : '评论已经真的发到 B站了。只有现在才能说"我评论了"，不要再多发一条同样的。'
      };
    } catch (error) {
      if (BiliInteract.isUncertain(error)) {
        this.budget?.markUnknown(id, 'B站没有回执');
        this.#log(kind === 'comment_reply' ? 'comment_reply' : 'comment', { bvid, title, chat, source, ok: false, detail: '结果未知：请求可能已经送达' });
        return {
          state: 'unknown', operation: 'comment', bvid, title,
          notice: '没收到 B站回执，这条评论可能已经发出去了。先用 bili_history 核实，别再发一遍。'
        };
      }
      this.budget?.markFailed(id, String(error.message || error));
      this.#log(kind === 'comment_reply' ? 'comment_reply' : 'comment', { bvid, title, chat, source, ok: false, detail: String(error.message || error) });
      throw error;
    }
  }
}
