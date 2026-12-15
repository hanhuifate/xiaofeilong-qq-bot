


import { parseBilibiliInput } from './bilibili.mjs';
import { adoptFrames } from './frame-intake.mjs';

const clean = value => String(value || '').replace(/\s+/g, ' ').trim();


export function chunkText(text, { size = 220, max = 8 } = {}) {
  const lines = String(text || '').split(/[\r\n]+/).map(clean).filter(Boolean);
  const out = [];
  let buffer = '';
  for (const line of lines) {
    if (buffer && buffer.length + line.length > size) { out.push(buffer); buffer = ''; }
    buffer += (buffer ? ' ' : '') + line;
    if (out.length >= max) break;
  }
  if (buffer && out.length < max) out.push(buffer);
  return out.slice(0, max);
}


export function pickComments(items, { size = 6 } = {}) {
  const seen = new Set();
  const unique = [];
  for (const item of [...(items || [])].sort((a, b) => (b.like || 0) - (a.like || 0))) {
    const text = clean(item.text);
    if (text.length < 4) continue;
    const key = text.slice(0, 24);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...item, text });
  }
  if (unique.length <= size) return unique;
  const top = unique.slice(0, Math.max(1, size - 2));

  const tail = unique.slice(top.length);
  const wanted = size - top.length;
  const step = Math.max(1, Math.floor(tail.length / Math.max(1, wanted)));
  const picked = [];
  for (let i = tail.length - 1; i >= 0 && picked.length < wanted; i -= step) picked.push(tail[i]);
  return [...top, ...picked].slice(0, size);
}


export function digestCommentsDetailed(items, { size = 6, width = 140 } = {}) {
  const picked = pickComments(items, { size });
  return {
    text: picked.map(x => `「${clean(x.text).slice(0, width)}」${x.like ? '（赞' + x.like + '）' : ''}`).join('；'),
    used: picked.length,
    fetched: Array.isArray(items) ? items.length : 0
  };
}


export function digestComments(items, { size = 6, width = 140 } = {}) {
  return digestCommentsDetailed(items, { size, width }).text;
}

export class BiliIngest {


  constructor({ client, store, recorder = null, now = Date.now, frames = null, keepFrames = 2, libraryRoot = null }) {
    this.client = client;
    this.store = store;

    this.recorder = recorder;
    this.now = now;
    this.frames = frames;
    const keep = Number(keepFrames);
    this.keepFrames = Number.isFinite(keep) ? Math.max(0, Math.min(4, keep)) : 2;
    this.libraryRoot = libraryRoot;
  }

  #log(entry) {
    try { return this.store.logActivity({ source: 'panel', ...entry }); }
    catch { return null; }
  }


  async #resolve(input, { chat = '' } = {}) {
    const ref = parseBilibiliInput(input);
    if (ref.kind === 'video') return ref;
    if (ref.kind === 'short') return this.client.resolveShort(ref.url);
    if (ref.kind === 'url') {
      const fromUrl = parseBilibiliInput(ref.url);
      if (fromUrl.kind === 'video') return fromUrl;
      throw Error('这个链接里没有视频号');
    }
    if (ref.kind === 'none') {

      const bare = String(input || '').match(/BV[0-9A-Za-z]{10}/);
      if (bare) return { kind: 'video', bvid: bare[0], page: 1 };
    }
    this.#log({ kind: 'skip', chat, ok: false, detail: '没有识别到视频' });
    throw Error('没有识别到 B 站视频，请给 BV 号或视频链接');
  }


  async ingest(input, { chat = '', share = false, withComments = true, withSubtitles = true,
    batch = '', source = '', commentSort = 'hot', commentPage = 1,
    withFrames = null, keepFrames = null, reason = '', force = false } = {}) {
    const ref = await this.#resolve(input, { chat });
    const called = [];
    const failed = [];
    const video = await this.client.video({ bvid: ref.bvid, aid: ref.aid });
    const pages = Array.isArray(video?.pages) ? video.pages : [];
    const url = `https://www.bilibili.com/video/${ref.bvid}${(Number(ref.page) || 1) > 1 ? '?p=' + ref.page : ''}`;


    let tags = [];
    try {
      if (typeof this.client.tags === 'function') { tags = await this.client.tags(video.bvid); called.push('tags'); }
    } catch (e) { failed.push('tags:' + e.message); }
    if (!tags.length) tags = (video.tag || []).map(t => clean(t?.tag_name ?? t)).filter(Boolean);

    const meta = this.store.upsertVideo({
      bvid: video.bvid, aid: video.aid, title: video.title, owner: video.owner?.name,
      duration: video.duration, pubdate: video.pubdate, description: video.desc
    }, {
      pages: pages.map(p => ({ page: p.page, cid: p.cid, title: p.part, duration: p.duration })),
      tags, fetchedAt: this.now()
    });

    if (!meta.changed && !force) {


      const known = this.#known(meta.bvid);
      this.#log({ kind: 'skip', chat, bvid: meta.bvid, title: clean(video.title), ok: true, detail: '内容版本未变',
        knownCards: known.cards.length, knownSubtitleLines: known.subtitleLines });
      this.#remember({
        bvid: meta.bvid, title: clean(video.title), owner: video.owner?.name || '', url,
        source, batch, status: 'skipped', detail: '内容版本未变', cards: {},
        read: { metadata: true, tags: false, subtitles: false, subtitleChars: 0, subtitleUsedChars: 0,
          comments: 0, commentsUsed: 0, frames: 0, audio: false }
      });
      return { bvid: meta.bvid, skipped: true, title: clean(video.title), cards: null, activity: 'skip', known };
    }

    const version = meta.version;
    const cards = [];
    let subtitleChars = 0;
    let subtitleUsedChars = 0;
    let subtitleChunks = 0;
    let subtitleLang = '';
    let commentSamples = 0;
    let commentUsed = 0;
    let beforeIds = new Set();
    try {
      beforeIds = new Set(this.store.db.prepare('SELECT id FROM bili_cards WHERE bvid=?').all(meta.bvid).map(row => row.id));
    } catch {                 }


    const description = clean(video.desc).replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 900);
    if (description) cards.push({ kind: 'summary', text: `${clean(video.title)}｜${description}`, importance: 0.6, confidence: 0.9 });
    else cards.push({ kind: 'summary', text: clean(video.title), importance: 0.5, confidence: 0.8 });

    const tagList = tags.slice(0, 12);
    if (tagList.length) cards.push({ kind: 'tag', text: '标签：' + tagList.join('、'), importance: 0.4, confidence: 0.9 });

    const page = pages[ref.page - 1] || pages[0] || null;


    const wantedFrames = Number(withFrames) || 0;
    const framesTask = (async () => {
      if (!this.frames || withFrames === false) return null;
      try {
        return await this.frames.grab({ bvid: video.bvid, cid: page?.cid || 0, title: video.title,
          duration: video.duration, count: wantedFrames, dedupe: true });
      } catch (error) { failed.push('frames:' + error.message); return null; }
    })();

    if (withSubtitles && page?.cid) {
      try {
        const subs = await this.client.subtitles(video.bvid, page.cid);
        called.push('subtitles');
        const chosen = subs.find(x => /zh/i.test(x.lan)) || subs[0];
        if (chosen?.url) {
          subtitleLang = String(chosen.lan || '');


          let lines = [];
          try { lines = await this.client.subtitleLines(chosen.url); } catch { lines = []; }
          if (lines.length && typeof this.recorder?.saveSubtitleLines === 'function') {
            try { this.recorder.saveSubtitleLines({ bvid: video.bvid, page: ref.page || 1, lang: subtitleLang, lines }); }
            catch { lines = lines.slice(); }
          }
          const text = lines.length ? lines.map(line => line.text).join('\n')
            : await this.client.subtitleText(chosen.url);
          subtitleChars = clean(text).length;

          const parts = chunkText(text);
          subtitleChunks = parts.length;
          subtitleUsedChars = parts.join(' ').length;
          for (const part of parts) {
            cards.push({ kind: 'knowledge', text: part, importance: 0.55, confidence: 0.85 });
          }
        }
      } catch (e) { failed.push('subtitles:' + e.message); }
    }

    if (withComments && video.aid) {
      try {
        const sort = commentSort === 'latest' ? 0 : 2;
        const { items } = await this.client.comments(video.aid, { page: Math.max(1, Number(commentPage) || 1), sort });
        called.push('comments:' + (commentSort === 'latest' ? 'latest' : 'hot'));
        const digest = digestCommentsDetailed(items);
        commentSamples = digest.fetched;
        commentUsed = digest.used;
        if (digest.text) {
          this.store.upsertCommentDigest(video.bvid, {
            page: ref.page || 1, text: digest.text, sampleCount: items.length, version, fetchedAt: this.now()
          });
          cards.push({ kind: 'comment_digest', text: '评论区：' + digest.text.slice(0, 600), importance: 0.35, confidence: 0.6 });
        }
      } catch (e) { failed.push('comments:' + e.message); }
    }


    const grabbed = await framesTask;
    let frameCount = 0;
    let intakeResult = null;
    if (grabbed?.paths?.length) {
      frameCount = grabbed.paths.length;
      const keep = keepFrames === null || keepFrames === undefined
        ? this.keepFrames : Math.max(0, Math.min(4, Number(keepFrames) || 0));
      if (keep > 0) {
        try {
          const libRoot = this.libraryRoot ||
            (await import('./asset-library.mjs')).DEFAULT_LIBRARY_ROOT;
          intakeResult = await adoptFrames({ root: '', bvid: video.bvid, title: clean(video.title),
            paths: grabbed.paths.slice(0, keep), frames: grabbed.frames.slice(0, keep),


            reason: reason || `看《${clean(video.title).slice(0, 40)}》时抽的一帧，画面本身有信息`,
            mark: '视频帧', apply: true, libraryRoot: libRoot });
        } catch (error) { failed.push('intake:' + error.message); }
      }
    }
    const framesDetail = frameCount
      ? `${frameCount} 帧` + (grabbed.dropped?.length ? `（丢${grabbed.dropped.length}张近似）` : '')
        + (intakeResult?.addedCount ? `，入库${intakeResult.addedCount}` : '')
      : '';

    const written = this.store.upsertCards(meta.bvid, cards, { version, page: ref.page || 1 });
    let shareId = null;
    if (share) shareId = this.store.queueShare({ bvid: meta.bvid, page: ref.page || 1, title: clean(video.title), reason: '手动标记' }).id;

    this.#log({
      kind: 'fetch', chat, bvid: meta.bvid, title: clean(video.title), ok: failed.length === 0,
      resultCount: written.inserted + written.updated,
      detail: [called.join('+') || 'metadata', framesDetail,
        failed.length ? '失败:' + failed.join(',') : ''].filter(Boolean).join(' · ')
    });


    let newIds = [];
    let updatedIds = [];
    try {
      const after = this.store.db.prepare('SELECT id,updated_at FROM bili_cards WHERE bvid=?').all(meta.bvid);
      const startedAt = this.now() - 5000;
      newIds = after.filter(row => !beforeIds.has(row.id)).map(row => row.id);
      updatedIds = after.filter(row => beforeIds.has(row.id) && Number(row.updated_at) >= startedAt).map(row => row.id);
    } catch {                      }
    this.#remember({
      bvid: meta.bvid, title: clean(video.title), owner: video.owner?.name || '', url,
      source, batch, status: failed.length ? 'partial' : 'ok',
      detail: [called.join('+') || 'metadata', framesDetail,
        failed.length ? '失败:' + failed.join(',') : ''].filter(Boolean).join(' · '),
      cards: { inserted: written.inserted, updated: written.updated, newIds, updatedIds },
      read: { metadata: true, descChars: clean(video.desc).length, tags: tagList.length > 0, tagCount: tagList.length,
        subtitles: subtitleChars > 0, subtitleChars, subtitleUsedChars, subtitleChunks,

        subtitleLines: (() => {

          try {
            return Number(this.store.db.prepare(
              'SELECT COUNT(*) n FROM video_subtitle_lines WHERE bvid=? AND page=?')
              .get(video.bvid, ref.page || 1)?.n || 0);
          } catch { return 0; }
        })(),
        subtitleTruncated: subtitleChars > 0 && subtitleUsedChars < subtitleChars,
        subtitleLang, comments: commentSamples, commentsUsed: commentUsed, commentSort,
        commentPage: Math.max(1, Number(commentPage) || 1),
        commentsTruncated: commentSamples > 0 && commentUsed < commentSamples,
        frames: frameCount, framesDropped: grabbed?.dropped?.length || 0,
        framesKept: intakeResult?.addedCount || 0, framesCached: intakeResult?.dedupedCount || 0,
        audio: false }
    });

    return {
      bvid: meta.bvid, title: clean(video.title), skipped: false,
      cards: written, queuedVectors: written.queued, failed, shareId,
      frames: grabbed ? { count: frameCount, at: grabbed.frames.map(f => f.at),
        dropped: grabbed.dropped || [], paths: grabbed.paths,
        kept: intakeResult?.addedCount || 0, cached: intakeResult?.dedupedCount || 0 } : null,
      activity: 'fetch'
    };
  }


  #known(bvid) {

    const empty = { cards: [], subtitleLines: 0, subtitleSample: '', depth: '', watchedAt: 0 };
    for (const owner of [this.recorder, this.store]) {
      try {
        const found = owner?.knownForBvid?.(bvid);
        if (found) return found;
      } catch {                           }
    }
    return empty;
  }


  #remember(payload) {
    try { return this.recorder?.recordSession?.({ ...payload, watchedAt: this.now() }) || null; }
    catch { return null; }
  }


  async search(keyword, { limit = 10, chat = '' } = {}) {
    const text = clean(keyword).slice(0, 60);
    if (!text) throw Error('搜索词为空');
    try {
      const items = await this.client.search(text, { pageSize: Math.min(20, limit) });
      this.#log({ kind: 'search', chat, query: text, ok: true, resultCount: items.length });
      return items.slice(0, limit);
    } catch (e) {
      this.#log({ kind: 'search', chat, query: text, ok: false, detail: e.message });
      throw e;
    }
  }
}
