


import { createHash } from 'node:crypto';

const ENDPOINT = 'https://api.bilibili.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const BV = /\bBV[0-9A-Za-z]{10}\b/;
const AV = /\bav(\d{1,12})\b/i;


function transient(error) {
  const name = String(error?.name || '');
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  if (error instanceof TypeError) return true;
  const message = String(error?.message || error);
  if (/BILI_HTTP_(429|5\d\d)\b/.test(message)) return true;
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|terminated|other side closed/i.test(message);
}


export function trackUrls(item) {
  const list = [
    item?.baseUrl || item?.base_url,
    ...(Array.isArray(item?.backupUrl) ? item.backupUrl : []),
    ...(Array.isArray(item?.backup_url) ? item.backup_url : [])
  ];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const url = String(raw || '').trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}


export function parseBilibiliInput(text) {
  const raw = String(text || '');
  const bv = raw.match(BV);
  if (bv) {
    const page = raw.match(/[?&]p=(\d{1,3})/);
    return { kind: 'video', bvid: bv[0], page: page ? Number(page[1]) : 1 };
  }
  const av = raw.match(AV);
  if (av) {
    const page = raw.match(/[?&]p=(\d{1,3})/);
    return { kind: 'video', aid: Number(av[1]), page: page ? Number(page[1]) : 1 };
  }
  if (/b23\.tv\//i.test(raw)) {
    const url = raw.match(/https?:\/\/b23\.tv\/[0-9A-Za-z]+/i);
    return { kind: 'short', url: url ? url[0] : '' };
  }
  if (/bilibili\.com\/video\//i.test(raw)) return { kind: 'url', url: raw.match(/https?:\/\/\S+/i)?.[0] || '' };
  return { kind: 'none' };
}


export function searchKeyword(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\bBV[0-9A-Za-z]{10}\b/gi, ' ')
    .replace(/\bav\d{1,12}\b/gi, ' ')
    .replace(/[【】\[\]（）()「」]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

export class BilibiliClient {
  constructor({ fetch: request = globalThis.fetch, timeoutMs = 8000, cookie = '', retries = 2 } = {}) {
    this.fetch = request;
    this.timeoutMs = timeoutMs;


    this.retries = Math.max(0, Math.min(4, Number(retries) || 0));

    this.cookie = cookie;

    this.#mixinKey = '';
    this.#mixinKeyAt = 0;
  }

  #mixinKey;
  #mixinKeyAt;


  async #jsonOnce(url) {
    const response = await this.fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', ...(this.cookie ? { Cookie: this.cookie } : {}) },
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (!response.ok) throw new Error('BILI_HTTP_' + response.status);
    const value = await response.json();

    if (value?.code !== 0) throw new Error('BILI_' + (value?.code ?? 'UNKNOWN') + (value?.message ? ': ' + value.message : ''));
    return value.data;
  }

  async #json(url) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#jsonOnce(url);
      } catch (error) {
        if (attempt >= this.retries || !transient(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
      }
    }
  }


  async resolveShort(url) {
    const response = await this.fetch(url, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(this.timeoutMs) });
    const location = response.headers?.get?.('location') || '';
    const parsed = parseBilibiliInput(location);
    if (parsed.kind === 'video') return parsed;
    throw new Error('BILI_SHORT_LINK_UNRESOLVED');
  }

  async video({ bvid, aid }) {
    const query = bvid ? 'bvid=' + encodeURIComponent(bvid) : 'aid=' + Number(aid);
    return this.#json(`${ENDPOINT}/x/web-interface/view?${query}`);
  }


  async profile({ mid } = {}) {
    const id = String(mid || '').trim();
    if (!/^\d{3,}$/.test(id)) throw Error('BILI_MID_INVALID');
    const q = new URLSearchParams({ mid: id, photo: 'false', platform: 'web' });
    const data = await this.#json(`${ENDPOINT}/x/web-interface/card?${q}`);
    return { mid: String(data?.card?.mid ?? id), name: String(data?.card?.name || ''),
      sign: String(data?.card?.sign || ''), level: Number(data?.card?.level) || 0,
      follower: Number(data?.follower) || 0 };
  }


  async relationStat({ mid } = {}) {
    const id = String(mid || '').trim();
    if (!/^\d{3,}$/.test(id)) throw Error('BILI_MID_INVALID');
    const data = await this.#json(`${ENDPOINT}/x/relation/stat?vmid=${encodeURIComponent(id)}`);
    return { mid: id, following: Number(data?.following) || 0, follower: Number(data?.follower) || 0 };
  }


  async searchByAuthor({ name, mid, limit = 10 } = {}) {
    const keyword = String(name || '').trim();
    if (!keyword) throw Error('BILI_AUTHOR_NAME_REQUIRED');
    const want = String(mid || '').trim();
    const data = await this.#json(`${ENDPOINT}/x/web-interface/search/type?search_type=video`
      + `&keyword=${encodeURIComponent(keyword)}&page=1&page_size=${Math.max(1, Math.min(50, limit))}`);
    const raw = Array.isArray(data?.result) ? data.result : [];


    const normalize = value => String(value || '').replace(/\s+/g, '').toLowerCase();
    const items = raw

      .filter((x) => {
        if (want) return String(x?.mid || '') === want;
        return normalize(stripTags(x?.author)) === normalize(keyword);
      })
      .map((x) => ({
        bvid: String(x?.bvid || ''), title: stripTags(x?.title), author: String(x?.author || ''),
        mid: String(x?.mid || ''), play: Number(x?.play) || 0,
        duration: this.#durationSeconds(x?.duration),
        pubdate: Number(x?.pubdate) || 0, description: stripTags(x?.description).slice(0, 160),
      })).filter((x) => x.bvid);
    return { items, source: 'search', complete: false, filteredOut: Math.max(0, raw.length - items.length),
      note: raw.length && !items.length
        ? '搜索返回的都是别人的视频（作者名对不上），已全部滤掉：这条名字没搜到对应的人。'
        : '来自搜索接口，只能覆盖被收录的部分投稿；不是完整投稿列表。' };
  }


  #durationSeconds(value) {
    const parts = String(value || '').split(':').map((x) => Number(x) || 0);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return Number(value) || 0;
  }


  async spaceVideos({ mid, limit = 10, page = 1 } = {}) {
    const id = String(mid || '').trim();
    if (!/^\d{3,}$/.test(id)) throw Error('BILI_MID_INVALID');
    const params = {
      mid: id, ps: String(Math.max(1, Math.min(50, limit))), pn: String(Math.max(1, page)),
      order: 'pubdate', platform: 'web', web_location: '1550101',
    };
    const signed = await this.wbiSign(params);
    if (!signed) throw Error('BILI_WBI_UNAVAILABLE');
    const data = await this.#json(`${ENDPOINT}/x/space/wbi/arc/search?${signed}`);
    const vlist = data?.list?.vlist || [];
    return {
      items: vlist.map((v) => ({
        bvid: String(v?.bvid || ''), title: stripTags(v?.title), author: String(v?.author || ''),


        mid: id, play: Number(v?.play) || 0, duration: this.#durationSeconds(v?.length),
        pubdate: Number(v?.created) || 0, description: stripTags(v?.description).slice(0, 160),
      })).filter((x) => x.bvid),
      total: Number(data?.page?.count) || vlist.length,
      source: 'space', complete: true,
    };
  }


  async wbiSign(params = {}) {
    try {
      if (!this.#mixinKey) {
        const nav = await this.fetch(`${ENDPOINT}/x/web-interface/nav`, {
          headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const navJson = await nav.json().catch(() => ({}));
        const imgUrl = String(navJson?.data?.wbi_img?.img_url || '');
        const subUrl = String(navJson?.data?.wbi_img?.sub_url || '');
        if (!imgUrl || !subUrl) return null;
        const imgKey = imgUrl.split('/').pop().split('.')[0];
        const subKey = subUrl.split('/').pop().split('.')[0];
        this.#mixinKey = this.#buildMixinKey(imgKey + subKey);

        this.#mixinKeyAt = Date.now();
      } else if (Date.now() - (this.#mixinKeyAt || 0) > 6 * 3600 * 1000) {

        this.#mixinKey = '';
        return this.wbiSign(params);
      }
      const table = [...Object.entries(params), ['wts', String(Math.floor(Date.now() / 1000))]]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v).replace(/[!'()*]/g, ''))}`)
        .join('&');
      const wRid = createHash('md5').update(table + this.#mixinKey).digest('hex');
      return `${table}&w_rid=${wRid}`;
    } catch {
      return null;
    }
  }


  #buildMixinKey(origin) {
    const MIXIN = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
      33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
      26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
      20, 34, 44, 52];
    return MIXIN.map((i) => origin[i] || '').join('').slice(0, 32);
  }

  async tags(bvid) {
    const data = await this.#json(`${ENDPOINT}/x/tag/archive/tags?bvid=${encodeURIComponent(bvid)}`);
    return (Array.isArray(data) ? data : []).map(x => String(x?.tag_name || '')).filter(Boolean);
  }


  async playurl({ bvid, cid, qn = 64 }) {
    const q = new URLSearchParams({
      bvid: String(bvid), cid: String(cid), qn: String(qn), fnval: '16', fourk: '0'
    });
    const data = await this.#json(`${ENDPOINT}/x/player/playurl?${q}`);
    const videos = (data?.dash?.video || []).map(v => ({
      id: Number(v.id) || 0,
      codecs: String(v.codecs || ''),
      bandwidth: Number(v.bandwidth) || 0,
      width: Number(v.width) || 0,
      height: Number(v.height) || 0,
      urls: trackUrls(v)
    })).map(v => ({ ...v, url: v.urls[0] || '' })).filter(v => v.url);


    const audio = (data?.dash?.audio || []).map(a => ({
      id: Number(a.id) || 0,
      codecs: String(a.codecs || ''),
      bandwidth: Number(a.bandwidth) || 0,
      mimeType: String(a.mimeType || ''),
      drm: !!a.drmType,
      urls: trackUrls(a)
    })).map(a => ({ ...a, url: a.urls[0] || '' })).filter(a => a.url);
    return { quality: Number(data?.quality) || 0, videos, audio, dur: Number(data?.timelength || 0) / 1000 };
  }


  async feed({ ps = 12, freshIdx = 1 } = {}) {
    const q = new URLSearchParams({
      ps: String(Math.max(1, Math.min(30, ps))), fresh_type: '3',
      fresh_idx: String(freshIdx), fresh_idx_1h: String(freshIdx), feed_version: 'V8'
    });
    const data = await this.#json(`${ENDPOINT}/x/web-interface/wbi/index/top/feed/rcmd?${q}`);
    return (data?.item || [])
      .filter(x => x?.bvid && (!x.goto || x.goto === 'av'))
      .map(x => ({
        bvid: String(x.bvid),
        cid: Number(x.cid) || 0,
        title: String(x.title || '').replace(/<[^>]*>/g, ''),
        owner: String(x.owner?.name || ''),
        duration: Number(x.duration) || 0,
        play: Number(x.stat?.view) || 0,
        like: Number(x.stat?.like) || 0,
        pubdate: Number(x.pubdate) || 0,
        reason: String(x.rcmd_reason?.content || x.rcmd_reason || '')
      }));
  }

  async search(keyword, { page = 1, pageSize = 20 } = {}) {
    const q = new URLSearchParams({ search_type: 'video', keyword: String(keyword || ''), page: String(page), page_size: String(pageSize) });
    const data = await this.#json(`${ENDPOINT}/x/web-interface/search/type?${q}`);
    return (data?.result || []).map(item => ({
      bvid: item.bvid, aid: item.aid, title: stripTags(item.title), author: item.author,
      play: Number(item.play) || 0, duration: item.duration, pubdate: Number(item.pubdate) || 0, description: stripTags(item.description)
    }));
  }


  async comments(aid, { page = 1, sort = 2 } = {}) {
    const q = new URLSearchParams({ type: '1', oid: String(aid), pn: String(page), sort: String(sort) });
    const data = await this.#json(`${ENDPOINT}/x/v2/reply?${q}`);
    const out = [];
    for (const reply of data?.replies || []) {
      out.push({ id: reply.rpid, user: reply.member?.uname, text: String(reply.content?.message || ''), like: Number(reply.like) || 0, depth: 0, at: Number(reply.ctime) || 0 });
      for (const child of reply.replies || []) {
        out.push({ id: child.rpid, user: child.member?.uname, text: String(child.content?.message || ''), like: Number(child.like) || 0, depth: 1, at: Number(child.ctime) || 0 });
      }
    }
    return { items: out, total: Number(data?.page?.count) || out.length };
  }


  async subtitles(bvid, cid) {
    const q = new URLSearchParams({ bvid: String(bvid), cid: String(cid) });
    const data = await this.#json(`${ENDPOINT}/x/player/wbi/v2?${q}`);
    return (data?.subtitle?.subtitles || []).map(x => ({ lan: x.lan, url: x.subtitle_url, ai: !!x.ai_status }));
  }

  async subtitleText(url) {
    const target = absoluteUrl(url);
    if (!target) throw Error('BILI_SUBTITLE_URL_INVALID');
    const response = await this.fetch(target, { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' }, signal: AbortSignal.timeout(this.timeoutMs) });
    if (!response.ok) throw new Error('BILI_SUBTITLE_HTTP_' + response.status);
    const value = await response.json();
    return (value?.body || []).map(x => String(x.content || '')).join('\n');
  }


  async subtitleLines(url) {
    const target = absoluteUrl(url);
    if (!target) throw Error('BILI_SUBTITLE_URL_INVALID');
    const response = await this.fetch(target, { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' }, signal: AbortSignal.timeout(this.timeoutMs) });
    if (!response.ok) throw new Error('BILI_SUBTITLE_HTTP_' + response.status);
    const value = await response.json();
    return (value?.body || []).map(item => ({
      start: Number(item?.from) || 0,
      end: Number(item?.to) || 0,
      text: String(item?.content || '').replace(/\s+/g, ' ').trim()
    })).filter(line => line.text);
  }


  async danmaku(cid) {
    const response = await this.fetch(`https://comment.bilibili.com/${Number(cid)}.xml`, {
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' }, signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (!response.ok) throw new Error('BILI_DANMAKU_HTTP_' + response.status);
    return parseDanmaku(await response.text());
  }
}

export function parseDanmaku(xml) {
  const out = [];
  const re = /<d p="([^"]*)">([\s\S]*?)<\/d>/g;
  let hit;
  while ((hit = re.exec(String(xml || '')))) {
    const parts = hit[1].split(',');
    out.push({ at: Math.round((Number(parts[0]) || 0) * 1000), mode: Number(parts[1]) || 1, text: decodeXml(hit[2]) });
  }
  return out;
}


export function toKnowledgeCard(video, { page } = {}) {
  if (!video?.bvid) throw new Error('BILI_VIDEO_REQUIRED');
  const pages = Array.isArray(video.pages) ? video.pages : [];
  const selected = page && pages[page - 1] ? pages[page - 1] : pages[0] || null;
  return {
    source: 'bilibili',
    bvid: video.bvid,
    aid: video.aid,
    title: String(video.title || '').slice(0, 200),
    owner: video.owner?.name || '',
    duration: Number(video.duration) || 0,
    pubdate: Number(video.pubdate) || 0,
    description: String(video.desc || '').slice(0, 2000),
    tags: (video.tags || []).map(x => String(x.tag_name || x)).filter(Boolean).slice(0, 20),
    page: selected ? { index: Number(selected.page) || 1, title: String(selected.part || ''), cid: Number(selected.cid), duration: Number(selected.duration) || 0 } : null,
    pages: pages.length,


    kind: 'external'
  };
}


export function absoluteUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.startsWith('//')) return 'https:' + text;
  if (/^https?:\/\//i.test(text)) return text;
  return '';
}

const stripTags = value => decodeXml(String(value || '').replace(/<[^>]*>/g, ''));
function decodeXml(value) {
  return String(value || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}
