


import fs from 'node:fs';
import path from 'node:path';
import { BiliFeed } from './bili-feed.mjs';
import { BiliIngest } from './bili-ingest.mjs';

const clean = value => String(value || '').replace(/\s+/g, ' ').trim();

const CN_DIGITS = {
  零: 0, 〇: 0, 一: 1, 壹: 1, 二: 2, 两: 2, 贰: 2, 三: 3, 叁: 3,
  四: 4, 肆: 4, 五: 5, 伍: 5, 六: 6, 陆: 6, 七: 7, 柒: 7, 八: 8, 捌: 8, 九: 9, 玖: 9
};


export function parseNumber(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  if (/^\d{1,4}$/.test(text)) return Number(text);
  let total = 0;
  let current = 0;
  for (const ch of text) {
    if (ch === '十' || ch === '拾') { total += (current || 1) * 10; current = 0; continue; }
    if (ch === '百' || ch === '佰') { total += (current || 1) * 100; current = 0; continue; }
    const digit = CN_DIGITS[ch];
    if (digit === undefined) return null;
    current = digit;
  }
  return total + current;
}

const STATUS = [
  /^(?:你|她)?(?:现在|这会儿|这会在|刚刚|刚才)?(?:在|正在)?(?:干|做|忙)(?:什么|啥|嘛|什么呢|啥呢|嘛呢)(?:呢|啊|呀)?[？?]?$/,
  /^(?:你|她)?(?:现在|这会儿|正在)?在(?:刷|看)(?:什么|啥)(?:视频|内容|呢|啊|呀)?[？?]?$/,
  /^(?:你)?(?:现在)?(?:在刷视频|在干嘛|干嘛呢|忙不忙|在忙吗|在刷什么|刷什么呢?|看什么呢?)[？?]?$/,
  /^(?:你)?(?:在|正在)?(?:刷|看)(?:视频)?吗[？?]?$/
];

const STOP = [
  /^(?:先|快|赶紧|马上)?(?:别|不要|不用|甭|停止|暂停)(?:再)?(?:刷|看|逛|找)(?:视频|b站|浏览|内容)*(?:了|啦|吧|呀)?$/,
  /^(?:别|不要|不用|甭)(?:再)?(?:刷|看)(?:了|啦|吧)?$/,
  /^(?:停|停下|停下来|停一停|暂停|打住|歇歇|歇会|歇一会|休息)(?:一下|一会|会儿|刷|看)?(?:吧|了)?$/,
  /^不(?:再)?(?:刷|看)(?:视频)?了(?:吧|啦)?$/
];

const VIDEO_WORD = /视频|b站|up主|内容|教程|科普|纪录片|短片|鬼畜|vlog|实况|直播回放/i;
const BROWSE_VERB = /刷|看|找|来|放|挑/;
const CN_NUM = '零〇一壹二两贰三叁四肆五伍六陆七柒八捌九玖十拾百佰';
const NOISE = /^(?:视频|内容|东西|片子|b站|bilibili|哔哩|一下|一些|点|点儿|几个|几个视频|的|吧|呀|啊|呢|嘛|我|你|它|看|看看|刷刷|找找|来|挑|视频吧)+$/i;


function isStop(value) {
  if (STOP.some(pattern => pattern.test(value))) return true;
  const lead = /^(?:先|快|赶紧|马上)?(?:别|不要|不用|甭)(?:再)?(?:刷|看)(?:视频|b站|浏览|内容)?(?:了|啦)?/.exec(value);
  if (!lead) return false;
  const rest = value.slice(lead[0].length).replace(/[，,。！!～~\s]/g, '');
  return /^(?:谢谢你|谢谢|谢了|你|啦|了|吧|呀|啊|好吗|好不好|行|可以|好|嗯|哦|哈)*$/.test(rest);
}

const ASKING_WHAT = new RegExp(
  '^(?:你|她|小肥龙)?(?:刚才|刚刚|刚|之前|上次|今天|昨天|这两天)?(?:都|还|又)?' +
  '(?:在|是)?(?:看|刷|瞧)(?:了|过|的)?(?:些)?(?:什么|啥|哪些|哪几个|哪几个视频|哪几个内容)'
);


const DEICTIC_VIDEO = /(?:这个|那个|这|那|刚才|刚刚|上面|上一条|前一个|这条|那条)(?:的)?(?:视频|片子|内容)|这个视频|那个视频/;
const CONTENT_QUESTION = new RegExp(
  '第\\s*[0-9一二三四五六七八九十百]+\\s*(?:句|段|秒|分钟|行|帧|个画面|分钟处)' +
  '|(?:说|讲|聊)(?:了|的)?(?:什么|啥)' +
  '|(?:转发|发给|传给我|分享给|发我|链接发|原视频|视频发)' +
  '|内容(?:是|是什么|大概)' +
  '|字幕'
);

function isBrowse(value) {
  if (!BROWSE_VERB.test(value)) return false;


  if (ASKING_WHAT.test(value)) return false;


  if (DEICTIC_VIDEO.test(value) && CONTENT_QUESTION.test(value)) return false;

  if (/^(?:我|自己)/.test(value) && !/(?:帮我|给我|让你|叫你|替我|麻烦)/.test(value)) return false;
  if (/^(?:我|你)?(?:在|正在)(?:刷|看)/.test(value) && !/[？?]/.test(value)) return false;
  if (VIDEO_WORD.test(value)) return true;
  if (/(?:继续|接着|再来|再)(?:刷|看)/.test(value) && !/(?:不要|别|不用)(?:再)?(?:刷|看)/.test(value)) return true;
  return /(?:刷|看|来|找)(?:点|些|几个|\d|[零〇一壹二两贰三叁四肆五伍六陆七柒八捌九玖十拾])/.test(value);
}


function extractMinutes(value) {
  let match = /(?:不超过|最多|小于|少于)?\s*(\d{1,3}|[一二两三四五六七八九十]{1,3})\s*分钟(?:以内|之内|以下|内)?/.exec(value);
  if (match) {
    const n = parseNumber(match[1]);
    if (n) return n;
  }
  match = /(?:不超过|最多)?\s*(\d{1,2})\s*个?小时(?:以内|之内|以下)?/.exec(value);
  if (match) return Number(match[1]) * 60;
  if (/半(?:个)?小时/.test(value)) return 30;
  return 0;
}

function extractCount(value) {
  let match = new RegExp(`(?:刷|看|找|来|放|挑)\\s*(\\d{1,3}|[${CN_NUM}]{1,3})\\s*(?:个|条|支|部|篇)`).exec(value);
  if (!match) match = new RegExp(`(\\d{1,3}|[${CN_NUM}]{1,3})\\s*(?:个|条|支|部|篇)(?:视频)?`).exec(value);
  if (!match) match = new RegExp(`(?:刷|看|来|找)\\s*(\\d{1,3}|[${CN_NUM}]{1,3})(?=\\s*(?:视频|b站|的|吧|呀|$))`, 'i').exec(value);
  if (!match) return null;
  const n = parseNumber(match[1]);
  return n && n > 0 ? n : null;
}

function cleanTopic(value) {
  let text = String(value || '')
    .replace(/[（(][^）)]{0,30}[）)]/g, ' ')
    .replace(new RegExp(`(?:不超过|最多|小于|少于)?\\s*\\d{1,3}\\s*分钟(?:以内|之内|以下|内)?`, 'g'), ' ')
    .replace(/\d{1,2}\s*个?小时(?:以内|之内|以下)?/g, ' ')
    .replace(/半(?:个)?小时/g, ' ')
    .replace(/(?:以内|之内|以下|以上|左右)(?:的)?/g, ' ');


  for (let i = 0; i < 2; i++) {
    text = text.replace(/^(?:关于|有关|讲|讲讲|说|说说|聊聊?|看看|瞧瞧|刷刷|找找|搜搜)/, '');
    text = text.replace(new RegExp(`^(?:[${CN_NUM}\\d]{1,3}|几)\\s*(?:个|条|支|部|篇)?`), '');
    text = text.replace(/^(?:的|点|些|点儿|几个|一些)/, '');
  }
  text = text.replace(/(?:相关的?|之类|这种|那种|的)$/, '');
  return text.replace(/^[，,、\s]+|[，,、\s]+$/g, '').trim();
}

function extractTopics(value) {
  const found = [];
  const push = part => {
    for (const piece of String(part || '').split(/[、,，和与及\/]|\s+/)) {
      const topic = cleanTopic(piece);
      if (!topic || topic.length > 20) continue;
      if (NOISE.test(topic)) continue;
      if (!found.includes(topic)) found.push(topic);
    }
  };
  for (const match of value.matchAll(/关于([^，。；;]{1,24}?)(?:的|相关)/g)) push(match[1]);
  for (const match of value.matchAll(/(?:刷|看|找|来|挑)(?:点|一些|些|几个)?([^，。；;]{1,28}?)(?:的)?(?:视频|内容|相关)/g)) push(match[1]);
  return found.slice(0, 4);
}


export function parseWatchCommand(raw, { defaultCount = 2, maxCount = 8, maxMinutes = 240 } = {}) {
  let text = clean(raw)
    .replace(/^(?:小肥龙|大肥龙|小飞龙)[，,：:\s]*/, '')
    .replace(/^[/／]\s*/, '')
    .replace(/[。！!，,～~]+$/g, '')
    .trim();
  if (!text) return null;
  const value = text.replace(/\s+/g, '');

  if (STATUS.some(pattern => pattern.test(value))) return { action: 'status' };
  if (isStop(value)) return { action: 'stop' };
  if (!isBrowse(value)) return null;

  const minutes = Math.max(0, Math.min(Number(maxMinutes) || 240, extractMinutes(value) || 0));
  const countRaw = extractCount(value.replace(new RegExp(`\\d{1,3}\\s*分钟(?:以内|之内|以下|内)?`, 'g'), ' '));
  const count = Math.max(1, Math.min(Number(maxCount) || 8, countRaw || Number(defaultCount) || 2));
  return {
    action: 'browse',
    count,
    topics: extractTopics(value),
    minutes,
    maxDurationSec: minutes ? minutes * 60 : 0
  };
}

const clock = at => new Date(Number(at) || Date.now())
  .toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export class BiliWatch {
  constructor({ bot = null, store, client, root = '', profile = () => ({}), notify = true,
    recorder = null, now = () => Date.now(), maxCount = 8, maxMinutes = 240, session = null,
    frames = null, keepFrames = 2, libraryRoot = '' } = {}) {
    this.bot = bot;
    this.store = store;
    this.client = client;
    this.root = root;
    this.recorder = recorder;


    this.frames = frames;
    this.keepFrames = Number.isFinite(Number(keepFrames)) ? Number(keepFrames) : 2;
    this.libraryRoot = String(libraryRoot || '');
    this.profileOf = typeof profile === 'function' ? profile : () => profile || {};
    this.notify = notify !== false;
    this.now = now;
    this.maxCount = Math.max(1, Number(maxCount) || 8);
    this.maxMinutes = Math.max(1, Number(maxMinutes) || 240);
    this.running = false;
    this.stopRequested = false;
    this.data = this.#load();


    this.session = session || null;
  }


  beginSession({ target = 1, source = 'autonomous', topics = [] } = {}) {
    if (!this.session) throw Error('BILI_SESSION_UNAVAILABLE');
    const snap = this.session.start({ target, source, topics });
    this.data = { ...this.data, id: snap.id, state: 'running', total: snap.target, done: 0,
      results: [], startedAt: snap.startedAt, endedAt: 0, stoppedBy: '', source: String(source || ''),
      topics: Array.isArray(topics) ? topics : [], error: '', cancelled: false };
    this.#save();
    return snap;
  }


  recordOutcome(bvid, outcome, { title = '', note = '' } = {}) {
    if (!this.session) return { ok: false, code: 'BILI_SESSION_UNAVAILABLE' };
    const out = this.session.record(bvid, outcome, { title, note });
    if (out.ok) {
      const kind = { completed: '看完', skipped: '跳过', failed: '失败', cached: '内容没变' }[outcome] || outcome;
      this.#log({ kind: 'session', bvid, title, ok: outcome !== 'failed',
        detail: `${kind}${note ? '：' + note : ''} — ${this.session.line()}` });
      if (outcome === 'skipped' && this.session.skipLeft <= 0) {

        this.session.data.endedReason = this.session.data.endedReason || 'skip_exhausted';
        this.session.save();
      }
    }
    return { ...out, session: this.session.snapshot() };
  }


  #statePath() { return this.root ? path.join(this.root, 'data/bili-watch.json') : ''; }

  #load() {
    const empty = {
      id: '', state: 'idle', total: 0, done: 0, current: null, results: [],
      startedAt: 0, endedAt: 0, stoppedBy: '', chat: '', source: '', topics: [], error: '', cancelled: false
    };
    const file = this.#statePath();
    if (!file) return empty;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      const data = { ...empty, ...(raw && typeof raw === 'object' ? raw : {}) };
      if (!Array.isArray(data.results)) data.results = [];
      if (!Array.isArray(data.topics)) data.topics = [];

      if (data.state === 'running') { data.state = 'interrupted'; data.endedAt = data.endedAt || this.now(); data.current = null; }
      return data;
    } catch { return empty; }
  }

  #save() {
    const file = this.#statePath();
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(this.data, null, 2));
      fs.renameSync(temp, file);
    } catch {                                                             }
  }

  #publish() {
    try { this.bot?.update?.({ biliWatch: this.brief() }); } catch {}
  }

  owner() { return String(this.bot?.moderation?.settings?.().owners?.[0] || ''); }

  #limits() {
    const raw = this.profileOf() || {};
    return {


      perRun: Math.max(1, Math.min(8, Number(raw.perRun) || 2)),
      dailyBudget: raw.dailyBudget === undefined || raw.dailyBudget === null ? 15 : Math.max(0, Math.min(50, Number(raw.dailyBudget) || 0)),

      maxDurationSec: Number(raw.maxDurationSec) || 3600
    };
  }

  #todayCount() {
    try {
      const day = new Date(this.now());
      day.setHours(0, 0, 0, 0);
      return this.store.countActivity({ kind: 'fetch', since: day.getTime() });
    } catch { return 0; }
  }

  #log(entry) {
    try { return this.store.logActivity({ source: 'owner', ...entry }); } catch { return null; }
  }

  #client() {
    const client = typeof this.client === 'function' ? this.client() : this.client;
    if (!client) throw Error('BILIBILI_CLIENT_UNAVAILABLE');
    return client;
  }


  #framesApi() {
    try {
      if (typeof this.frames === 'function') return this.frames() || null;
      return this.frames || this.bot?.biliFrames || null;
    } catch { return null; }
  }

  #feed() {
    const client = this.#client();

    if (this._feed && this._feedClient === client) return this._feed;
    this._feedClient = client;
    this._feed = new BiliFeed({
      client,
      store: this.store,
      ingest: new BiliIngest({ client, store: this.store, recorder: this.recorder, now: this.now,
        frames: this.#framesApi(), keepFrames: this.keepFrames, libraryRoot: this.libraryRoot }),
      profile: this.profileOf() || {},
      now: this.now
    });
    return this._feed;
  }


  async watchLink(input, { reason = '', source = 'link', withFrames = null, keepFrames = null, force = false } = {}) {
    const text = String(input || '').trim();
    if (!text) throw Error('BILI_LINK_EMPTY');
    const client = this.#client();
    const ingest = new BiliIngest({ client, store: this.store, recorder: this.recorder, now: this.now,
      frames: this.#framesApi(), keepFrames: this.keepFrames, libraryRoot: this.libraryRoot });
    const result = await ingest.ingest(text, { chat: '', source, reason, withFrames, keepFrames, force });
    this.#log({ kind: 'link', bvid: String(result?.bvid || ''), title: String(result?.title || ''),
      ok: !(result?.failed?.length), resultCount: result?.cards?.inserted || 0,
      detail: [result?.skipped ? '之前看过' : (force ? '强制重看' : ''), result?.frames?.count ? `${result.frames.count}帧` : '',
        result?.failed?.length ? '失败:' + result.failed.join(',') : ''].filter(Boolean).join(' · ') });
    return result;
  }


  async candidates({ limit = 12, topics = [] } = {}) {    const words = (Array.isArray(topics) ? topics : String(topics || '').split(/[,，、\s]+/)).map(clean).filter(Boolean).slice(0, 4);
    return this.#feed().candidates({ limit, topics: words, pageSize: 20 });
  }


  recent(limit = 6) {
    const size = Math.max(1, Math.min(10, Number(limit) || 6));
    const rows = [];
    const seen = new Set();
    for (const item of [...(this.data.results || [])].reverse()) {
      const bvid = String(item?.bvid || '');
      if (!bvid || seen.has(bvid)) continue;
      seen.add(bvid);
      rows.push({ title: String(item?.title || ''), bvid, at: Number(item?.at) || 0,
        ok: !item?.error, why: (item?.why || []).slice(0, 2) });
    }
    try {
      const day = new Date(this.now());
      day.setHours(0, 0, 0, 0);
      for (const row of this.store.activity({ limit: 30 })) {
        if (row.kind !== 'browse' && row.kind !== 'fetch') continue;
        if (Number(row.at) < day.getTime()) continue;
        const bvid = String(row.bvid || '');
        if (!bvid || seen.has(bvid)) continue;
        seen.add(bvid);
        rows.push({ title: String(row.title || ''), bvid, at: Number(row.at) || 0, ok: row.ok !== false, why: [] });
      }
    } catch {                                                                }
    return rows.sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, size);
  }


  brief() {
    const limits = this.#limits();

    const target = Math.max(0, Math.round(Number(this.data.target) || 0));
    const session = this.session?.snapshot?.() || null;
    return {
      state: this.running ? 'watching' : this.data.state,
      done: this.data.done || 0,
      total: this.data.total || 0,
      target,
      completedThisRun: session && ['running', 'ended'].includes(session.state) ? session.completed : (this.data.done || 0),
      skippedThisRun: session?.skipped || 0,
      skipLimit: session?.skipLimit || 0,
      failedThisRun: session?.failed || 0,
      sessionLine: session?.line || '',
      currentTitle: this.data.current?.title || '',
      stoppedBy: this.data.stoppedBy || '',
      startedAt: this.data.startedAt || 0,
      endedAt: this.data.endedAt || 0,
      todayCount: this.#todayCount(),
      dailyBudget: limits.dailyBudget,
      recent: this.recent(),
      session: this.session?.snapshot?.() || null
    };
  }

  status() {
    return {
      ...this.brief(),
      running: this.running,
      results: this.data.results || [],
      topics: this.data.topics || [],
      error: this.data.error || '',
      cancelled: !!this.data.cancelled,
      updatedAt: this.now()
    };
  }

  statusText() {
    const { dailyBudget } = this.#limits();
    const today = this.#todayCount();
    const target = Math.max(0, Math.round(Number(this.data.target) || 0));
    const session = this.session?.snapshot?.() || null;


    const cap = target
      ? `这次的目标是 ${target} 个，已经看完 ${session ? session.completed : (this.data.done || 0)} 个`
        + `${session?.skipped ? `、没兴趣跳过 ${session.skipped}/${session.skipLimit}` : ''}`
        + `${session?.failed ? `、请求失败 ${session.failed}` : ''}。今天累计 ${today} 个。`
      : dailyBudget ? `今天已经抓了 ${today} 个，上限 ${dailyBudget} 个。` : `今天已经抓了 ${today} 个。`;
    if (this.running) {
      const index = Math.min(this.data.total || 1, (this.data.done || 0) + 1);
      const title = this.data.current?.title ? `《${this.data.current.title}》` : '';
      return `正在看第 ${index}/${this.data.total} 个${title}。${cap}想让我停就说“别刷了”。`;
    }
    if (this.data.state === 'interrupted') {
      return `上次看到第 ${(this.data.done || 0) + 1} 个时服务重启了，没接着刷。${cap}`;
    }
    if (this.data.endedAt) {
      const stopped = this.data.stoppedBy ? '，是你叫停的' : '';
      const named = this.recent(3).filter(item => item.title).map(item => `《${item.title}》`);
      const more = (this.data.done || 0) > named.length && named.length ? ` 等 ${this.data.done} 个` : '';
      const shown = named.length ? `：${named.join('、')}${more}` : '';
      return `现在没在刷 B 站，在跟你聊天。上次 ${clock(this.data.endedAt)} 看了 ${this.data.done || 0} 个${stopped}${shown}。${cap}`;
    }
    return `现在没在刷 B 站，在跟你聊天。今天还没抓过视频。${cap}`;
  }


  async start({ count, topics = [], maxDurationSec = 0, bvids = [], source = 'owner', chat = '', notify = this.notify,
    commentSort = 'hot', commentPage = 1, target = 0 } = {}) {
    if (this.running) {
      return { ok: false, reason: 'running', message: '还在看上一批呢，想换的话先说“别刷了”。', status: this.status() };
    }
    const limits = this.#limits();
    let wanted = Math.max(1, Math.min(this.maxCount, Math.round(Number(count) || limits.perRun)));
    const words = (Array.isArray(topics) ? topics : String(topics || '').split(/[,，、\s]+/)).map(clean).filter(Boolean).slice(0, 4);
    const cap = maxDurationSec ? Math.max(60, Math.min(this.maxMinutes * 60, Math.round(Number(maxDurationSec) || 0))) : 0;

    let preview;
    try {
      preview = await this.#feed().preview({ pageSize: 20, topics: words, limit: wanted, maxDurationSec: cap });
    } catch (error) {
      this.#log({ kind: 'skip', ok: false, detail: '挑视频失败：' + (error.message || error) });
      return { ok: false, reason: 'preview_failed', message: 'B 站那边没读出推荐，这次没开始：' + String(error.message || error).slice(0, 80) };
    }


    const explicit = Math.max(0, Math.min(this.maxCount, Math.round(Number(target) || 0)));
    if (explicit > 0) wanted = explicit;
    let picks = preview.picks.map(pick => ({ ...pick })).slice(0, wanted);
    if (!explicit && preview.remainingToday <= 0) {
      const message = `今天已经到 ${preview.profile?.dailyBudget ?? limits.dailyBudget} 个上限了，明天再刷。`;
      this.#log({ kind: 'skip', ok: false, detail: message });
      return { ok: false, reason: 'budget', message };
    }
    if (bvids.length) {
      const wantedSet = new Set(bvids.map(String));
      const kept = picks.filter(pick => wantedSet.has(pick.bvid));

      picks = kept.length ? kept : [...wantedSet].slice(0, wanted).map(bvid => ({
        bvid, title: '', owner: '', duration: 0, play: 0, score: 0, why: ['点名要看的']
      }));
    }
    if (!picks.length) {
      const message = preview.remainingToday <= 0
        ? `今天已经到 ${preview.profile?.dailyBudget ?? limits.dailyBudget} 个上限了，明天再刷。`
        : '这一屏没有合适的：要么超过时长上限，要么太冷、或者都已经看过了。';
      this.#log({ kind: 'skip', ok: false, detail: message });
      return { ok: false, reason: 'empty', message };
    }

    const id = `b${this.now().toString(36)}`;
    this.running = true;
    this.stopRequested = false;
    this.data = {
      id, state: 'running', total: picks.length, done: 0, current: null, results: [],
      startedAt: this.now(), endedAt: 0, stoppedBy: '', chat: String(chat || ''),
      source: String(source || 'owner'), topics: words, error: '', cancelled: false
    };
    this.#save();
    this.#publish();
    if (this.session && !this.session.active) {

      this.session.start({ target: picks.length, source: String(source || 'owner'), topics: words });
      this.data.sessionId = this.session.data.id;
    }
    void this.#run({ picks, topics: words, cap, notify, commentSort, commentPage, target: explicit });
    return {
      ok: true,
      id,
      total: picks.length,
      remainingToday: preview.remainingToday,
      picks: picks.map(pick => ({ bvid: pick.bvid, title: pick.title, owner: pick.owner, duration: pick.duration, play: pick.play, why: pick.why })),
      topics: words
    };
  }

  async #run({ picks, topics, cap, notify, commentSort = 'hot', commentPage = 1, target = 0 }) {
    try {
      const result = await this.#feed().browse({
        limit: picks.length,
        picks,
        topics,
        commentSort,
        commentPage,
        target,
        maxDurationSec: cap,
        batch: this.data.id,
        source: this.data.source,
        shouldStop: () => this.stopRequested,
        onProgress: progress => this.#progress(progress)
      });
      this.data.cancelled = !!result.cancelled;
      if (result.skipped) this.data.error = result.skipped;
    } catch (error) {
      this.data.error = String(error?.message || error).slice(0, 200);
    } finally {
      if (this.session?.active && !this.stopRequested) this.session.finish({ reason: 'done' });
      this.running = false;
      this.data.state = 'idle';
      this.data.endedAt = this.now();
      this.data.current = null;
      this.#save();
      this.#publish();
      if (notify) await this.#report();
    }
  }

  #progress({ phase, pick, result, error }) {
    if (phase === 'start') {
      this.data.current = { bvid: pick.bvid, title: pick.title || '' };
      this.#save();
      this.#publish();
      return;
    }
    if (phase === 'done' || phase === 'failed') {
      this.data.done = (this.data.done || 0) + 1;
      const entry = {
        bvid: pick.bvid,
        title: result?.title || pick.title || '',
        at: this.now(),
        why: pick.why || []
      };
      if (phase === 'failed') entry.error = String(error?.message || error || '抓取失败');
      else {
        entry.skipped = !!result?.skipped;
        if (result?.cards) entry.cards = { inserted: result.cards.inserted || 0, updated: result.cards.updated || 0 };
      }
      if (this.session?.active) {

        const outcome = phase === 'failed' ? 'failed' : result?.skipped ? 'cached' : 'completed';
        this.recordOutcome(pick.bvid, outcome, { title: entry.title,
          note: phase === 'failed' ? String(error?.message || error || '').slice(0, 120) : '' });
      }
      this.data.results.push(entry);
      this.data.current = null;
      this.#save();
      this.#publish();
    }
  }

  stop(reason = 'owner') {
    if (!this.running) {
      return { ok: false, reason: 'idle', message: '现在没在刷。', text: this.statusText(), status: this.status() };
    }
    this.stopRequested = true;
    if (!this.data.stoppedBy) this.data.stoppedBy = String(reason || 'owner');
    this.#save();
    this.#publish();
    const current = this.data.current?.title;
    return {
      ok: true,
      reason: 'stopping',
      message: current ? `行，不刷了。手上这个《${current}》抓完就停。` : '行，不刷了，后面几个都不看了。',
      status: this.status()
    };
  }

  reportText() {
    const results = this.data.results || [];
    const failed = results.filter(item => item.error).length;
    const lines = [`看完了 ${results.length} 个${failed ? `，其中 ${failed} 个没抓成` : ''}${this.data.cancelled ? '（你叫停的，剩下的没看）' : ''}：`];
    results.slice(0, 8).forEach((item, index) => {
      let line = `${index + 1}. 《${item.title || item.bvid}》`;
      if (item.error) line += ` · 失败：${item.error}`;
      else if (item.skipped) line += ' · 内容没变，跳过';
      else if (item.cards) line += ` · ${item.cards.inserted + item.cards.updated} 张知识卡`;
      lines.push(line);
      if (item.why?.length) lines.push('   为什么看：' + item.why.join('；'));
    });
    if (this.data.error) lines.push('说明：' + this.data.error);
    const { dailyBudget } = this.#limits();
    lines.push(`今天累计 ${this.#todayCount()} 个${dailyBudget ? ` / 上限 ${dailyBudget}` : ''}。`);
    return lines.join('\n').slice(0, 1200);
  }


  observationText() {
    const results = this.data.results || [];
    const failed = results.filter(item => item.error);
    const lines = [];
    if (this.data.cancelled) lines.push('（这轮是主人叫停的，后面的没看）');
    if (!results.length) lines.push('这轮一个视频都没看成。');
    else {
      lines.push(`这轮一共看了 ${results.length} 个：${results.length - failed.length} 个正常读完` +
        `${failed.length ? `，${failed.length} 个没抓成` : ''}。`);
      results.slice(0, 8).forEach((item, index) => {
        const title = `《${item.title || item.bvid}》`;
        if (item.error) lines.push(`${index + 1}. ${title} 没抓成：${String(item.error).slice(0, 80)}`);
        else if (item.skipped) lines.push(`${index + 1}. ${title} 内容没变，跳过`);
        else lines.push(`${index + 1}. ${title} 读完了`);
        const why = (item.why || []).filter(Boolean);
        if (why.length) lines.push(`   当时想看的原因：${why.join('；')}`);
      });
      if (results.length > 8) lines.push(`（还有 ${results.length - 8} 个没列出来）`);
    }
    if (this.data.error) lines.push(`说明：${String(this.data.error).slice(0, 120)}`);
    return lines.join('\n').slice(0, 900);
  }


  async #report() {
    if (!this.notify || !this.bot?.ready) return;
    const chat = String(this.data.chat || '');
    if (!/^private:\d+$/.test(chat)) return;
    if (this.bot.paused?.(chat)) return;
    const owner = chat.slice('private:'.length);

    try {
      this.bot.memory?.add?.(chat, {
        id: `${chat}:bili-watch:${this.data.id}:observation`, at: Date.now(),
        role: 'system', speaker: '后台记录', forUser: owner,
        text: this.observationText(), _biliWatch: true
      });
    } catch {                             }
    if (typeof this.bot.queue?.push !== 'function' || typeof this.bot.drain !== 'function') return;
    const event = {
      post_type: 'message', message_type: 'private', group_id: chat,
      user_id: Number(owner), message_id: `bili-watch:${this.data.id}`,
      message: [{ type: 'text', data: { text: '' } }], _scheduled: true, _biliWatchReport: true
    };
    const question = [
      '（后台刚把这轮刷视频的结果记成上面那条"后台记录"，主人没有发新消息。）',
      '要不要提、怎么提由你判断：想提就挑一个你真在意的视频，用自己的话说一句感受、疑问，或者顺着它提一件旧事；',
      '不想说就把 shouldReply 设为 false，别硬凑一句。别念清单、别报数量和额度——那些在面板上，他问进度时再讲。'
    ].join('');
    try {
      this.bot.queue.push({ event, question, mode: 'direct', key: `${chat}:${owner}`,
        epoch: this.bot.connectionEpoch, enqueuedAt: Date.now(), biliWatchReport: true });
      await this.bot.drain();
    } catch {                     }
  }


  async handleOwnerMessage(event, text) {
    if (!this.bot || event?.message_type !== 'private') return false;
    const owner = this.owner();
    if (!owner || String(event.user_id) !== owner) return false;
    if (event._mixedBatch) return false;
    const intent = parseWatchCommand(text, { defaultCount: this.#limits().perRun, maxCount: this.maxCount, maxMinutes: this.maxMinutes });
    if (!intent) return false;

    if (intent.action === 'status') {


      if (!this.running && this.data.state !== 'interrupted') return false;
      await this.bot.reply(event, this.statusText());
      return true;
    }
    if (intent.action === 'stop') {
      const result = this.stop('owner');
      await this.bot.reply(event, result.message);
      return true;
    }


    return false;
  }
}
