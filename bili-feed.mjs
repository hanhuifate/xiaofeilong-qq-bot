


import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_PROFILE = {
  likes: [],
  blocks: [],
  maxDurationSec: 60 * 60,
  minPlay: 10000,
  perRun: 2,
  dailyBudget: 6
};

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
};

const clean = value => String(value || '').trim();


export function parseClock(value) {
  if (typeof value === 'number') return value;
  const text = String(value || '').trim();
  if (!text) return 0;
  const parts = text.split(':').map(part => Number(part));
  if (parts.some(n => !Number.isFinite(n))) return Number(text) || 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return Number(text) || 0;
}

export function normalizeProfile(raw = {}) {
  const list = value => (Array.isArray(value) ? value : String(value || '').split(/[,，、\s]+/))
    .map(clean).filter(Boolean).slice(0, 40);
  return {
    likes: list(raw.likes),
    blocks: list(raw.blocks),
    maxDurationSec: clampInt(raw.maxDurationSec, 60, 4 * 3600, DEFAULT_PROFILE.maxDurationSec),
    minPlay: clampInt(raw.minPlay, 0, 100_000_000, DEFAULT_PROFILE.minPlay),


    perRun: clampInt(raw.perRun, 1, 8, DEFAULT_PROFILE.perRun),
    dailyBudget: clampInt(raw.dailyBudget, 0, 50, DEFAULT_PROFILE.dailyBudget)
  };
}

export function profilePath(root) {
  return path.join(root, 'data/bili-interest.json');
}


export function loadProfile(root, { interests = null } = {}) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(profilePath(root), 'utf8').replace(/^\uFEFF/, '')); } catch {}
  const merged = { ...raw };
  if (interests) {
    if (Array.isArray(interests.likes)) merged.likes = interests.likes;
    if (Array.isArray(interests.blocks)) merged.blocks = interests.blocks;
  }
  return normalizeProfile(merged);
}

export function saveProfile(root, patch) {
  const merged = normalizeProfile({ ...loadProfile(root), ...(patch || {}) });
  const file = profilePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(merged, null, 2));
  fs.renameSync(temp, file);
  return merged;
}

const hits = (text, words) => {
  const haystack = String(text || '').toLowerCase();
  return (words || []).filter(word => haystack.includes(String(word).toLowerCase()));
};


export function popularityScore(play) {
  const value = Math.max(0, Number(play) || 0);
  if (!value) return 0;
  return Math.min(3, Math.log10(1 + value) / 2);
}


export function scoreItem(item, profile, { seen = new Set(), owners = new Set() } = {}) {
  const title = clean(item?.title);
  const reason = clean(item?.reason);
  const why = [];
  const blocked = hits(title + ' ' + reason, profile.blocks);
  if (blocked.length) return { keep: false, score: 0, why: ['命中屏蔽词：' + blocked.join('、')] };
  if (seen.has(String(item?.bvid))) return { keep: false, score: 0, why: ['已经看过'] };
  if (Number(item?.duration) > profile.maxDurationSec) {
    return { keep: false, score: 0, why: [`时长 ${Math.round(Number(item.duration) / 60)} 分钟，超过上限`] };
  }
  if (Number(item?.play) < profile.minPlay) {
    return { keep: false, score: 0, why: [`播放 ${Number(item.play) || 0}，太冷`] };
  }

  const titleHits = hits(title, profile.likes);
  const reasonHits = hits(reason, profile.likes);
  let score = titleHits.length * 3 + reasonHits.length + popularityScore(item?.play);
  if (titleHits.length) why.push('标题含「' + titleHits.join('」「') + '」');
  if (reasonHits.length) why.push('推荐理由提到「' + reasonHits.join('」「') + '」');
  if (!titleHits.length && !reasonHits.length) why.push('没有命中兴趣词，只按热度排');
  if (owners.has(String(item?.owner))) return { keep: false, score, why: why.concat('同一 UP 本轮已选过') };
  why.push('播放 ' + Math.round(Number(item?.play) / 10000) + ' 万');
  return { keep: true, score: Math.round(score * 100) / 100, why };
}


export function rankFeed(items, profile, { seen = new Set(), limit = profile.perRun } = {}) {
  const owners = new Set();
  const out = [];
  const scored = (items || [])
    .map(item => ({ item, ...scoreItem(item, profile, { seen, owners: new Set() }) }))
    .sort((a, b) => b.score - a.score);
  for (const entry of scored) {
    if (!entry.keep) continue;
    if (owners.has(String(entry.item.owner))) continue;
    owners.add(String(entry.item.owner));
    out.push(entry);
    if (out.length >= limit) break;
  }
  return out;
}

export class BiliFeed {
  constructor({ client, store, ingest, profile, now = Date.now }) {
    this.client = client;
    this.store = store;
    this.ingest = ingest;
    this.profile = profile;
    this.now = now;
  }

  #todayStart() {
    const d = new Date(this.now());
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  #seenSet() {
    const rows = this.store.db.prepare("SELECT bvid FROM bili_videos WHERE status='active'").all();
    return new Set(rows.map(row => row.bvid));
  }


  async #candidates({ pageSize = 20, useSearch = true, words = this.profile?.likes || [] } = {}) {


    let items = [];
    let feedError = null;
    try {
      items = await this.client.feed({ ps: pageSize, freshIdx: 1 });
    } catch (error) {
      feedError = error;
      items = [];
    }
    const searchable = useSearch && typeof this.client.search === 'function' && words.length;
    if (!searchable) {
      if (!items.length && feedError) throw feedError;
      return items;
    }
    const topics = words.slice(0, 3);
    const extra = [];
    for (const word of topics) {
      try {
        const found = await this.client.search(word, { pageSize: 6 });
        for (const hit of found) {
          extra.push({
            bvid: String(hit.bvid || ''),
            title: String(hit.title || ''),
            owner: String(hit.author || hit.owner || ''),
            duration: parseClock(hit.duration),
            play: Number(hit.play) || 0,
            like: 0,
            pubdate: Number(hit.pubdate) || 0,
            reason: '按兴趣词「' + word + '」搜到'
          });
        }
      } catch {                                                 }
    }
    const byId = new Map();
    for (const item of [...items, ...extra]) {
      if (!item.bvid || byId.has(item.bvid)) continue;
      byId.set(item.bvid, item);
    }
    const merged = [...byId.values()];
    if (!merged.length && feedError) throw feedError;
    return merged;
  }


  #effective({ topics = [], maxDurationSec = 0 } = {}) {
    const words = (Array.isArray(topics) ? topics : String(topics || '').split(/[,，、\s]+/))
      .map(clean).filter(Boolean).slice(0, 8);
    const profile = { ...DEFAULT_PROFILE, ...(this.profile || {}), ...(words.length ? { likes: words } : {}) };
    if (!Array.isArray(profile.likes)) profile.likes = words;
    if (!Array.isArray(profile.blocks)) profile.blocks = [];
    if (maxDurationSec) {


      profile.maxDurationSec = Math.max(60, Math.min(Math.round(Number(maxDurationSec) || 0), 3600));
    }
    return profile;
  }


  async preview({ pageSize = 20, useSearch = true, topics = [], limit, maxDurationSec = 0 } = {}) {
    const profile = this.#effective({ topics, maxDurationSec });
    const items = await this.#candidates({ pageSize, useSearch, words: profile.likes });
    const seen = this.#seenSet();
    const ranked = rankFeed(items, profile, { seen, limit: Math.max(1, Number(limit) || profile.perRun) });
    const rejected = items.length - ranked.length;
    return {
      candidates: items.length,
      rejected,
      picks: ranked.map(entry => ({
        bvid: entry.item.bvid, title: entry.item.title, owner: entry.item.owner,
        duration: entry.item.duration, play: entry.item.play,
        score: entry.score, why: entry.why, reason: entry.item.reason
      })),
      profile,
      remainingToday: Math.max(0, profile.dailyBudget - this.store.countActivity({ kind: 'fetch', since: this.#todayStart() }))
    };
  }


  async candidates({ pageSize = 20, limit = 12, topics = [] } = {}) {
    const profile = this.#effective({ topics });
    const raw = await this.#candidates({ pageSize, words: profile.likes });
    const watched = new Map();
    try {
      for (const row of this.store.db.prepare('SELECT bvid,title,fetched_at FROM bili_videos').all())
        watched.set(String(row.bvid), { at: Number(row.fetched_at) || 0, title: String(row.title || '') });
    } catch {                    }


    const buckets = new Map();
    const seen = new Set();
    for (const item of raw) {
      const bvid = String(item?.bvid || '');
      if (!/^BV[0-9A-Za-z]{10}$/.test(bvid) || seen.has(bvid)) continue;
      seen.add(bvid);
      const title = clean(item.title);
      if (hits(title + ' ' + clean(item.reason), profile.blocks).length) continue;
      const key = item.reason ? String(item.reason) : '首页推荐';
      if (!buckets.has(key)) buckets.set(key, []);
      const hitWords = hits(title, profile.likes);
      const duration = Number(item.duration) || 0;
      const why = [];
      if (item.reason) why.push(String(item.reason));
      why.push(hitWords.length ? '标题提到「' + hitWords.join('」「') + '」' : '标题和现在的兴趣词没有直接关系');
      if (duration) why.push('时长 ' + Math.round(duration / 60) + ' 分钟');
      if (Number(item.play)) why.push('播放 ' + Math.round(Number(item.play) / 10000) + ' 万');
      const before = watched.get(bvid);
      if (before) why.push('以前看过');
      buckets.get(key).push({
        bvid, title, owner: clean(item.owner), durationSec: duration,
        play: Number(item.play) || 0, like: Number(item.like) || 0, pubdate: Number(item.pubdate) || 0,
        watchedBefore: !!before, lastWatchedAt: before?.at || 0,
        source: item.reason ? 'search' : 'feed', why
      });
    }
    const lists = [...buckets.values()];
    const out = [];
    const cap = Math.max(1, Math.min(30, Number(limit) || 12));
    for (let round = 0; out.length < cap; round++) {
      let moved = false;
      for (const list of lists) {
        if (round >= list.length) continue;
        out.push(list[round]);
        moved = true;
        if (out.length >= cap) break;
      }
      if (!moved) break;
    }

    this.lastCandidates = out;
    return out;
  }

  async browse({ limit = this.profile.perRun, bvids = [], picks = null, topics = [], maxDurationSec = 0,
    shouldStop = null, onProgress = null, batch = '', source = 'feed', commentSort = 'hot', commentPage = 1,
    target = 0 } = {}) {
    const profile = this.#effective({ topics, maxDurationSec });
    const spent = this.store.countActivity({ kind: 'fetch', since: this.#todayStart() });


    const explicit = Math.max(0, Math.min(8, Math.round(Number(target) || 0)));
    const budget = explicit > 0
      ? explicit
      : Math.max(0, this.profile.dailyBudget - spent);
    if (budget <= 0) {
      const message = `今天已经看了 ${spent} 个，达到每日上限 ${this.profile.dailyBudget}。`;
      this.store.logActivity({ kind: 'skip', source: 'feed', ok: false, detail: message });
      return { watched: [], skipped: message, spent };
    }
    const want = explicit > 0
      ? explicit
      : Math.min(Math.max(1, Number(limit) || profile.perRun), budget);
    let chosen;
    if (Array.isArray(picks) && picks.length) {


      chosen = picks.map(pick => ({ ...pick })).slice(0, want);
    } else {
      const wanted = new Set(bvids.map(String));
      const known = new Map((this.lastCandidates || []).map(item => [item.bvid, item]));
      const fromList = wanted.size ? [...wanted].map(bvid => known.get(bvid)).filter(Boolean) : [];
      if (wanted.size && fromList.length === wanted.size) {

        chosen = fromList.map(item => ({ ...item, score: 0, why: item.why }));
      } else {


        const view = await this.preview({ pageSize: 20, topics, maxDurationSec, limit: want });
        chosen = view.picks;
        if (bvids.length) {
          chosen = view.picks.filter(pick => wanted.has(pick.bvid));
          if (!chosen.length) {
            chosen = [...wanted].map(bvid => ({ bvid, title: '', owner: '', duration: 0, play: 0, score: 0, why: ['她点名要看的'] }));
          }
        }
      }
      chosen = chosen.slice(0, want);
    }
    if (!chosen.length) {
      this.store.logActivity({ kind: 'skip', source: 'feed', ok: false, detail: '这一屏没有值得看的' });
      return { watched: [], skipped: '这一屏没有值得看的', spent, total: 0 };
    }
    const watched = [];
    let cancelled = false;
    for (const pick of chosen) {
      if (typeof shouldStop === 'function' && shouldStop()) { cancelled = true; break; }


      this.store.logActivity({ kind: 'browse', source: 'feed', bvid: pick.bvid, title: pick.title,
        query: '', ok: true, resultCount: Math.round(pick.score * 100), detail: pick.why.join('；') });
      try { onProgress?.({ phase: 'start', pick, total: chosen.length }); } catch {}
      try {
        const result = await this.ingest.ingest(pick.bvid, { chat: '', batch: String(batch || ''),
          source: String(source || 'feed'), commentSort, commentPage });
        watched.push({ ...pick, skipped: !!result.skipped, cards: result.cards });
        try { onProgress?.({ phase: 'done', pick, result, total: chosen.length }); } catch {}
      } catch (error) {
        this.store.logActivity({ kind: 'fetch', source: 'feed', bvid: pick.bvid, title: pick.title,
          ok: false, detail: '抓取失败：' + error.message });
        watched.push({ ...pick, error: error.message });
        try { onProgress?.({ phase: 'failed', pick, error, total: chosen.length }); } catch {}
      }
    }
    return { watched, skipped: '', spent, total: chosen.length, cancelled };
  }
}
