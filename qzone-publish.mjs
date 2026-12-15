


import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const hash = value => createHash('sha256').update(String(value)).digest('hex');
const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();


export const QZONE_PLATFORM = { maxImages: 9, maxImageBytes: 5 * 1024 * 1024, maxChars: 2000, maxGroups: 6 };

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);

function mmss(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export class QzonePublisher {
  constructor({ bot, root, store, videoMemory = null, stickers = null, frames = null,
    doubao = null, publicImages = null, now = () => Date.now(), dailyLimit = 6 } = {}) {
    this.bot = bot;
    this.root = root;
    this.store = store;
    this.db = store?.db || null;
    this.videoMemory = videoMemory;
    this.stickers = stickers;
    this.frames = frames;
    this.doubao = doubao;
    this.publicImages = publicImages;
    this.now = now;
    this.dailyLimit = Math.max(1, Number(dailyLimit) || 6);
    this.running = new Set();
    this.ready = false;
  }

  ensure() {
    if (this.ready || !this.db) return this;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS qzone_posts(
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'friends',
        status TEXT NOT NULL,
        tid TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        plan_id TEXT NOT NULL DEFAULT '',
        group_index INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        published_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS qzone_posts_time ON qzone_posts(created_at DESC);
      CREATE INDEX IF NOT EXISTS qzone_posts_status ON qzone_posts(status,created_at DESC);
      CREATE TABLE IF NOT EXISTS qzone_post_assets(
        post_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        kind TEXT NOT NULL,
        ref_id TEXT NOT NULL DEFAULT '',
        path TEXT NOT NULL,
        at_ms INTEGER NOT NULL DEFAULT 0,
        source_label TEXT NOT NULL DEFAULT '',
        origin_url TEXT NOT NULL DEFAULT '',
        license TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY(post_id,position)
      );
      CREATE TABLE IF NOT EXISTS qzone_post_refs(
        post_id TEXT NOT NULL,
        ref_kind TEXT NOT NULL,
        ref_id TEXT NOT NULL,
        bvid TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(post_id,ref_kind,ref_id)
      );
      CREATE TABLE IF NOT EXISTS qzone_asset_jobs(
        id TEXT PRIMARY KEY,
        post_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        kind TEXT NOT NULL,
        spec TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        path TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS qzone_asset_jobs_post ON qzone_asset_jobs(post_id,position);
    `);
    this.ready = true;
    return this;
  }


  #videoTitle(bvid) {
    try {
      const row = this.db.prepare('SELECT title FROM bili_videos WHERE bvid=?').get(String(bvid));
      if (row?.title) return String(row.title);
    } catch {                               }
    try { return String(this.videoMemory?.sessionForBvid(String(bvid))?.title || ''); }
    catch { return ''; }
  }

  #framePath(bvid, at) {
    const direct = path.join(this.root, 'data', 'bili-frames', String(bvid), `${bvid}-${Math.round(Number(at) || 0)}.jpg`);
    return fs.existsSync(direct) ? direct : '';
  }

  #safeFile(file, { maxBytes = QZONE_PLATFORM.maxImageBytes } = {}) {
    const text = String(file || '');
    if (!text) throw Error('QZONE_ASSET_MISSING');
    const stat = fs.statSync(text);
    if (!stat.isFile() || stat.size <= 0) throw Error('QZONE_ASSET_MISSING');
    if (stat.size > maxBytes) throw Error('QZONE_ASSET_TOO_LARGE');
    const ext = path.extname(text).slice(1).toLowerCase();
    if (!IMAGE_EXT.has(ext)) throw Error('QZONE_ASSET_FORMAT_REJECTED');
    return { path: text, bytes: stat.size };
  }


  async resolveImage(spec = {}) {
    const source = String(spec.source || '').toLowerCase();
    if (source === 'sticker' || source === 'generated') {
      const row = this.stickers?.get(String(spec.id || ''));
      if (!row) throw Error('QZONE_ASSET_NOT_FOUND');
      if (row.kind !== 'generated') throw Error('QZONE_ASSET_NOT_PUBLIC');
      const file = this.stickers.filePath(row);
      const safe = this.#safeFile(file);
      return { kind: 'generated', refId: row.id, path: safe.path, at: 0,
        sourceLabel: '自己画的', originUrl: '', license: '' };
    }
    if (source === 'frame') {
      const bvid = String(spec.bvid || '');
      if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) throw Error('BILI_BVID_INVALID');
      const at = Math.max(0, Math.round(Number(spec.at) || 0));
      let file = this.#framePath(bvid, at);
      if (!file) {
        if (!this.frames) throw Error('QZONE_FRAME_UNAVAILABLE');
        const grabbed = await this.frames.grab({ bvid, at: [at], count: 1 });
        file = grabbed?.paths?.[0] || '';
      }
      const safe = this.#safeFile(file);
      const title = this.#videoTitle(bvid) || String(spec.title || '') || bvid;


      try { this.videoMemory?.attachFrames?.({ bvid, frames: [{ at, path: safe.path }] }); } catch {}
      return { kind: 'frame', refId: bvid, path: safe.path, at,
        sourceLabel: `视频《${title}》${mmss(at)} 抽帧`,
        originUrl: `https://www.bilibili.com/video/${bvid}`, license: '' };
    }
    if (source === 'public') {
      if (!this.publicImages) throw Error('QZONE_PUBLIC_LIBRARY_UNAVAILABLE');
      const picked = spec.url
        ? await this.publicImages.download({ ...spec, thumbUrl: spec.url, fileUrl: spec.url })
        : await this.publicImages.pick(String(spec.query || ''), { limit: Number(spec.limit) || 4 });
      const safe = this.#safeFile(picked.path);
      return { kind: 'public', refId: picked.id || '', path: safe.path, at: 0,
        sourceLabel: picked.sourceLabel || `公开图库 · ${picked.license || '未标注'}`,
        originUrl: picked.pageUrl || '', license: picked.license || '' };
    }
    if (source === 'chat' || source === 'library' || source === 'image') {
      throw Error('QZONE_ASSET_NOT_PUBLIC');
    }
    throw Error('QZONE_ASSET_SOURCE_INVALID');
  }

  async #insertAsset(postId, position, asset) {
    this.db.prepare(`INSERT INTO qzone_post_assets
        (post_id,position,kind,ref_id,path,at_ms,source_label,origin_url,license,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(post_id,position) DO UPDATE SET kind=excluded.kind,ref_id=excluded.ref_id,
          path=excluded.path,at_ms=excluded.at_ms,source_label=excluded.source_label,
          origin_url=excluded.origin_url,license=excluded.license`)
      .run(String(postId), position, asset.kind, String(asset.refId || ''), String(asset.path),
        Math.round((Number(asset.at) || 0) * 1000), clean(asset.sourceLabel).slice(0, 200),
        String(asset.originUrl || ''), String(asset.license || ''), this.now());
  }


  #dedupe(content) {
    return hash([clean(content), 'qzone']).slice(0, 32);
  }

  #spamGuard() {
    const since = this.now() - 86400000;
    const row = this.db.prepare(`SELECT COUNT(*) n FROM qzone_posts WHERE status='published' AND published_at>=?`).get(since);
    const n = Number(row?.n) || 0;
    if (n >= this.dailyLimit) throw Error(`QZONE_RATE_LIMIT: 今天已经发了 ${n} 条（上限 ${this.dailyLimit}），明天再发。`);
    return n;
  }

  #insertPost({ content, visibility, status, source, planId = '', groupIndex = 0, contentHash }) {
    const at = this.now();
    const id = hash([contentHash, planId, groupIndex, at]).slice(0, 24);
    this.db.prepare(`INSERT INTO qzone_posts
        (id,content,visibility,status,tid,error,plan_id,group_index,content_hash,source,created_at,updated_at,published_at)
        VALUES(?,?,?,?,'','',?,?,?,?,?,?,0)`)
      .run(id, clean(content), visibility, status, planId, groupIndex, contentHash, source, at, at);
    return id;
  }

  #row(id) {
    const row = this.db.prepare('SELECT * FROM qzone_posts WHERE id=?').get(String(id));
    if (!row) return null;
    return { ...row, assets: this.assets(row.id), refs: this.refs(row.id) };
  }

  assets(postId) {
    return this.db.prepare('SELECT * FROM qzone_post_assets WHERE post_id=? ORDER BY position').all(String(postId))
      .map(row => ({ position: Number(row.position), kind: row.kind, refId: row.ref_id, path: row.path,
        at: Math.round((Number(row.at_ms) || 0) / 1000), sourceLabel: row.source_label,
        originUrl: row.origin_url, license: row.license }));
  }

  refs(postId) {
    return this.db.prepare('SELECT * FROM qzone_post_refs WHERE post_id=?').all(String(postId))
      .map(row => ({ kind: row.ref_kind, id: row.ref_id, bvid: row.bvid, note: row.note }));
  }


  #checkRefs(refs = []) {
    const out = [];
    for (const ref of Array.isArray(refs) ? refs.slice(0, 12) : []) {
      const kind = String(ref?.kind || '');
      const id = String(ref?.id || '');
      if (!id) continue;
      if (kind === 'video_note') {
        const note = this.videoMemory?.getNote(id);
        if (!note || note.status !== 'active') throw Error('QZONE_REF_NOT_FOUND');
        out.push({ kind, id, bvid: note.bvid, note: note.text.slice(0, 120) });
      } else if (kind === 'video_session') {
        const session = this.videoMemory?.session(id);
        if (!session) throw Error('QZONE_REF_NOT_FOUND');
        out.push({ kind, id, bvid: session.bvid, note: session.title || '' });
      } else if (kind === 'bili_card') {
        const row = this.db.prepare("SELECT id,bvid,text FROM bili_cards WHERE id=? AND status='active'").get(id);
        if (!row) throw Error('QZONE_REF_NOT_FOUND');
        out.push({ kind, id, bvid: row.bvid, note: String(row.text || '').slice(0, 120) });
      } else {
        throw Error('QZONE_REF_KIND_INVALID');
      }
    }
    return out;
  }

  #saveRefs(postId, refs) {
    for (const ref of refs) {
      this.db.prepare(`INSERT INTO qzone_post_refs(post_id,ref_kind,ref_id,bvid,note) VALUES(?,?,?,?,?)
        ON CONFLICT(post_id,ref_kind,ref_id) DO UPDATE SET note=excluded.note`)
        .run(String(postId), ref.kind, ref.id, ref.bvid || '', ref.note || '');
    }
  }


  async publish({ content = '', visibility = 'friends', images = [], refs = [], source = 'autonomy',
    groups = null, preview = false, planId = '', groupIndex = 0, postId = '', dropFailed = false } = {}) {
    this.ensure();


    if (postId) return this.#resume({ postId, images, dropFailed, preview });
    if (Array.isArray(groups) && groups.length) {
      if (groups.length > QZONE_PLATFORM.maxGroups) {
        throw Error(`QZONE_GROUP_LIMIT: 一次最多分 ${QZONE_PLATFORM.maxGroups} 条发布，这次有 ${groups.length} 组。`);
      }
      const plan = planId || hash(['plan', this.now(), content]).slice(0, 20);
      const seen = new Set();
      const results = [];
      for (const [index, group] of groups.entries()) {
        const body = clean(group?.content ?? content);
        const key = this.#dedupe(body);
        if (seen.has(key)) {
          results.push({ status: 'skipped', group: index, message: '这一组和前面内容完全一样，跳过了。' });
          continue;
        }
        seen.add(key);
        try {
          results.push(await this.publish({ content: body, visibility: group?.visibility || visibility,
            images: group?.images || [], refs: group?.refs || refs, source, preview, planId: plan, groupIndex: index }));
        } catch (error) {
          results.push({ status: 'failed', group: index, message: String(error?.message || error) });
        }

        if (['waiting_assets', 'uncertain', 'failed'].includes(results.at(-1).status)) break;
      }
      const done = results.filter(r => ['published', 'preview', 'skipped'].includes(r.status)).length;
      return { status: done === groups.length ? (preview ? 'preview' : 'published') : done ? 'partial' : results.at(-1)?.status || 'failed',
        planId: plan, groups: results,
        message: done === groups.length ? `分 ${done} 条发布完成。`
          : `只完成了 ${done}/${groups.length} 条，剩下的没发；原因见每组结果。` };
    }

    const body = clean(content);
    if (!body) throw Error('QZONE_CONTENT_EMPTY');
    if (body.length > QZONE_PLATFORM.maxChars) {
      throw Error(`QZONE_CONTENT_TOO_LONG: 平台单条正文最多 ${QZONE_PLATFORM.maxChars} 字，这次 ${body.length} 字。`);
    }
    if (!['friends', 'public', 'self'].includes(visibility)) throw Error('QZONE_VISIBILITY_INVALID');
    const list = Array.isArray(images) ? images : [];
    if (list.length > QZONE_PLATFORM.maxImages) {

      throw Error(`QZONE_IMAGE_LIMIT: 平台一条说说最多 ${QZONE_PLATFORM.maxImages} 张图，这次给了 ${list.length} 张。请自己挑选、拼成一张，或者用 groups 分成几条发布。`);
    }
    const checkedRefs = this.#checkRefs(refs);
    const contentHash = this.#dedupe(body);
    const duplicate = this.db.prepare(`SELECT id,updated_at FROM qzone_posts
      WHERE content_hash=? AND status='published' AND published_at>=? ORDER BY published_at DESC LIMIT 1`)
      .get(contentHash, this.now() - 7 * 86400000);
    if (duplicate) return { status: 'duplicate', postId: duplicate.id, message: '这条内容最近已经发过，没有重复发。' };

    const uncertain = this.db.prepare(`SELECT id FROM qzone_posts
      WHERE content_hash=? AND status IN ('uncertain','publishing') AND updated_at>=? ORDER BY updated_at DESC LIMIT 1`)
      .get(contentHash, this.now() - 2 * 3600000);
    if (uncertain) {
      return { status: 'uncertain', postId: uncertain.id,
        message: '同样的内容刚才提交过但没拿到确认回执；先去空间核实，不要直接重发。' };
    }


    const ready = [];
    const jobs = [];
    const failed = [];
    for (const [position, spec] of list.entries()) {
      if (String(spec?.source || '').toLowerCase() === 'draw') {
        const prompt = clean(spec?.prompt);
        if (!prompt) { failed.push({ position, error: 'QZONE_DRAW_PROMPT_EMPTY' }); continue; }
        jobs.push({ position, kind: 'draw', spec: { prompt, size: spec?.size || '' } });
        continue;
      }
      try {
        ready.push({ position, asset: await this.resolveImage(spec) });
      } catch (error) {
        const message = String(error?.message || error);


        if (/QZONE_ASSET_NOT_PUBLIC|QZONE_ASSET_SOURCE_INVALID|QZONE_IMAGE_FORMAT_REJECTED/.test(message)) throw error;
        failed.push({ position, error: message.slice(0, 200) });
      }
    }

    const draftId = this.#insertPost({ content: body, visibility, status: 'drafting', source, planId, groupIndex, contentHash });
    this.#saveRefs(draftId, checkedRefs);

    if (failed.length) {
      for (const item of ready) await this.#insertAsset(draftId, item.position, item.asset);
      for (const job of jobs) this.#addJob(draftId, job);
      this.#setStatus(draftId, 'needs_choice', { error: failed.map(f => `${f.position + 1}:${f.error}`).join('; ').slice(0, 300) });
      return {
        status: 'needs_choice', postId: draftId, failed,
        ready: ready.length, pending: jobs.length,
        message: `有 ${failed.length} 张图没准备好（${failed.map(f => `第 ${f.position + 1} 张：${f.error}`).join('；')}）。`
          + '要换一张、等一会儿、改成纯文字，还是这次不发？正文和图都先留着，没发出去。'
      };
    }

    if (jobs.length) {
      for (const job of jobs) this.#addJob(draftId, job);
      for (const item of ready) await this.#insertAsset(draftId, item.position, item.asset);
      this.#setStatus(draftId, 'waiting_assets');

      return { status: 'waiting_assets', postId: draftId, pending: jobs.length,
        message: `还有 ${jobs.length} 张图在准备，齐了会自动按这条正文发布，不会先发一条没图的。` };
    }
    for (const item of ready) await this.#insertAsset(draftId, item.position, item.asset);

    if (preview) {
      this.#setStatus(draftId, 'preview');
      return { status: 'preview', postId: draftId, content: body, images: this.assets(draftId).map(a => a.sourceLabel || a.kind) };
    }
    return this.#deliver(draftId);
  }

  #addJob(postId, job) {
    const id = hash([postId, job.position, this.now()]).slice(0, 24);
    this.db.prepare(`INSERT INTO qzone_asset_jobs(id,post_id,position,kind,spec,state,path,error,created_at,updated_at)
      VALUES(?,?,?,?,?,'pending','','',?,?)`)
      .run(id, String(postId), job.position, job.kind, JSON.stringify(job.spec), this.now(), this.now());
    return id;
  }

  #setStatus(postId, status, patch = {}) {
    const at = this.now();
    const fields = ['status=?', 'updated_at=?'];
    const args = [status, at];
    if (patch.tid !== undefined) { fields.push('tid=?'); args.push(String(patch.tid || '')); }
    if (patch.error !== undefined) { fields.push('error=?'); args.push(String(patch.error || '')); }
    if (status === 'published') { fields.push('published_at=?'); args.push(at); }
    this.db.prepare(`UPDATE qzone_posts SET ${fields.join(',')} WHERE id=?`).run(...args, String(postId));
  }


  async #resume({ postId, images = [], dropFailed = false, preview = false } = {}) {
    const row = this.#row(postId);
    if (!row) throw Error('QZONE_POST_NOT_FOUND');
    if (row.status === 'published') return { status: 'published', postId, tid: row.tid, reused: true };
    if (!['needs_choice', 'drafting'].includes(row.status)) {
      throw Error(`QZONE_POST_NOT_WAITING: 这条现在是 ${row.status}，不需要再处理素材。`);
    }
    const list = Array.isArray(images) ? images : [];
    if (list.length) {

      this.db.prepare('DELETE FROM qzone_post_assets WHERE post_id=?').run(String(postId));
      const failed = [];
      for (const [position, spec] of list.entries()) {
        try { await this.#insertAsset(postId, position, await this.resolveImage(spec)); }
        catch (error) {
          const message = String(error?.message || error);
          if (/QZONE_ASSET_NOT_PUBLIC|QZONE_ASSET_SOURCE_INVALID|QZONE_IMAGE_FORMAT_REJECTED/.test(message)) throw error;
          failed.push({ position, error: message.slice(0, 200) });
        }
      }
      if (failed.length) {
        this.#setStatus(postId, 'needs_choice', { error: failed.map(f => `${f.position + 1}:${f.error}`).join('; ').slice(0, 300) });
        return { status: 'needs_choice', postId, failed, message: `换上的图里还有 ${failed.length} 张不行，没有发出去。` };
      }
    } else if (!dropFailed) {
      throw Error('QZONE_NEEDS_CHOICE: 这条还缺图。给她新的一组 images，或者明确 dropFailed=true 用现有的图/纯文字发。');
    }
    if (preview) {
      this.#setStatus(postId, 'preview');
      return { status: 'preview', postId, content: row.content, images: this.assets(postId).map(a => a.sourceLabel || a.kind) };
    }
    this.db.prepare("UPDATE qzone_posts SET error='' WHERE id=?").run(String(postId));
    return this.#deliver(postId);
  }

  async #deliver(postId) {
    const row = this.#row(postId);
    if (!row) throw Error('QZONE_POST_NOT_FOUND');
    if (row.status === 'published') return { status: 'published', postId, tid: row.tid, reused: true };
    if (row.status === 'uncertain') throw Error('QZONE_PREVIOUS_RESULT_UNCERTAIN');
    if (row.status === 'publishing') throw Error('QZONE_PREVIOUS_RESULT_UNCERTAIN');
    this.#spamGuard();
    this.#setStatus(postId, 'publishing');
    try {
      const images = row.assets.map(asset => pathToFileURL(asset.path).href);
      const result = await this.bot.api.call('send_qzone_msg', {
        content: row.content,
        images,
        ugc_right: { public: 1, friends: 4, self: 64 }[row.visibility] || 4
      });
      const tid = result?.tid ?? result?.data?.tid;
      if (!tid) throw Error('QZONE_RESULT_UNCONFIRMED');
      this.#setStatus(postId, 'published', { tid: String(tid), error: '' });
      try { this.store.audit('global', 'qzone', 'published', { postId, tid: String(tid), images: row.assets.length }); } catch {}
      return { status: 'published', postId, tid: String(tid), images: row.assets.length,
        sources: row.assets.map(asset => asset.sourceLabel).filter(Boolean) };
    } catch (error) {

      this.#setStatus(postId, 'uncertain', { error: String(error?.message || error).slice(0, 300) });
      throw error;
    }
  }


  jobs(postId) {
    return this.db.prepare('SELECT * FROM qzone_asset_jobs WHERE post_id=? ORDER BY position').all(String(postId))
      .map(row => ({ id: row.id, position: Number(row.position), kind: row.kind, state: row.state,
        path: row.path, error: row.error, spec: (() => { try { return JSON.parse(row.spec); } catch { return {}; } })() }));
  }


  async tick() {
    this.ensure();
    const waiting = this.db.prepare("SELECT * FROM qzone_posts WHERE status='waiting_assets' ORDER BY created_at LIMIT 5").all();
    for (const post of waiting) {
      if (this.running.has(post.id)) continue;
      this.running.add(post.id);
      try { await this.#advance(post); }
      catch (error) {
        this.#setStatus(post.id, 'failed', { error: '素材准备失败：' + String(error?.message || error).slice(0, 200) });
      } finally { this.running.delete(post.id); }
    }
    return waiting.length;
  }

  async #advance(post) {
    const jobs = this.jobs(post.id);
    if (!jobs.length) { await this.#deliver(post.id); return; }
    if (this.now() - Number(post.created_at) > 30 * 60000) {
      this.#setStatus(post.id, 'failed', { error: '素材准备超时（30 分钟），没有发布' });
      return;
    }
    for (const job of jobs) {
      if (job.state === 'ready') continue;
      if (job.state === 'failed') {
        this.#setStatus(post.id, 'failed', { error: `有 ${jobs.filter(j => j.state === 'failed').length} 张图没准备好，没有发布` });
        return;
      }
      if (job.kind !== 'draw' || !this.doubao) {
        this.#failJob(job.id, 'QZONE_JOB_UNSUPPORTED');
        this.#setStatus(post.id, 'failed', { error: '素材任务类型不支持，没有发布' });
        return;
      }
      this.db.prepare("UPDATE qzone_asset_jobs SET state='running',updated_at=? WHERE id=? AND state='pending'").run(this.now(), job.id);
      try {
        const created = await this.doubao.generate('qzone:' + post.id, { prompt: job.spec.prompt });
        const result = await this.doubao.waitFor(created.job_id);
        const file = result?.status === 'completed' ? (result.imagePaths || [])[0] : '';
        if (!file) throw Error('QZONE_DRAW_FAILED');
        const safe = this.#safeFile(file);
        this.db.prepare("UPDATE qzone_asset_jobs SET state='ready',path=?,error='',updated_at=? WHERE id=?")
          .run(safe.path, this.now(), job.id);
        await this.#insertAsset(post.id, job.position, {
          kind: 'generated', refId: created.job_id || '', path: safe.path, at: 0,
          sourceLabel: '自己画的', originUrl: '', license: ''
        });
      } catch (error) {
        this.#failJob(job.id, String(error?.message || error).slice(0, 160));
        this.#setStatus(post.id, 'failed', { error: '有图没生成出来，没有发布：' + String(error?.message || error).slice(0, 160) });
        return;
      }
    }
    const after = this.jobs(post.id);
    if (after.every(job => job.state === 'ready')) await this.#deliver(post.id);
    else if (after.some(job => job.state === 'failed')) this.#setStatus(post.id, 'failed', { error: '有图没准备好，没有发布' });
  }

  #failJob(id, error) {
    this.db.prepare("UPDATE qzone_asset_jobs SET state='failed',error=?,updated_at=? WHERE id=?")
      .run(String(error).slice(0, 200), this.now(), String(id));
  }

  cancel(postId, reason = '取消') {
    this.ensure();
    const row = this.#row(postId);
    if (!row) throw Error('QZONE_POST_NOT_FOUND');
    if (['published', 'uncertain'].includes(row.status)) throw Error('QZONE_CANNOT_CANCEL');
    this.#setStatus(postId, 'cancelled', { error: String(reason).slice(0, 120) });
    return { status: 'cancelled', postId };
  }


  posts({ limit = 20, offset = 0, status = '' } = {}) {
    this.ensure();
    const where = [];
    const args = [];
    if (status) { where.push('status=?'); args.push(String(status)); }
    const rows = this.db.prepare(`SELECT * FROM qzone_posts ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, Math.max(1, Math.min(100, Number(limit) || 20)), Math.max(0, Number(offset) || 0));
    return rows.map(row => ({ ...row, assets: this.assets(row.id), refs: this.refs(row.id), jobs: this.jobs(row.id) }));
  }

  post(postId) { this.ensure(); return this.#row(postId); }


  references({ kind = '', id = '' } = {}) {
    this.ensure();
    const rows = this.db.prepare('SELECT * FROM qzone_post_refs WHERE ref_kind=? AND ref_id=?').all(String(kind), String(id));
    return rows.map(row => {
      const post = this.db.prepare('SELECT id,content,status,created_at,published_at,tid FROM qzone_posts WHERE id=?').get(row.post_id);
      return post ? { postId: post.id, content: post.content, status: post.status,
        createdAt: Number(post.created_at), publishedAt: Number(post.published_at) } : null;
    }).filter(Boolean);
  }

  stats() {
    this.ensure();
    const one = (sql, ...args) => Number(this.db.prepare(sql).get(...args)?.n) || 0;
    return {
      posts: one('SELECT COUNT(*) n FROM qzone_posts'),
      published: one("SELECT COUNT(*) n FROM qzone_posts WHERE status='published'"),
      waiting: one("SELECT COUNT(*) n FROM qzone_posts WHERE status='waiting_assets'"),
      needsChoice: one("SELECT COUNT(*) n FROM qzone_posts WHERE status='needs_choice'"),
      preview: one("SELECT COUNT(*) n FROM qzone_posts WHERE status='preview'"),
      uncertain: one("SELECT COUNT(*) n FROM qzone_posts WHERE status='uncertain'"),
      failed: one("SELECT COUNT(*) n FROM qzone_posts WHERE status='failed'")
    };
  }
}
