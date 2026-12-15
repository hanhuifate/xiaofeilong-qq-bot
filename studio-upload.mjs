


import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const MEMBER = 'https://member.bilibili.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';


export function scrub(text) {
  return String(text ?? '')
    .replace(/SESSDATA=[^;\s"'&]+/gi, 'SESSDATA=[已隐藏]')
    .replace(/bili_jct=[^;\s"'&]+/gi, 'bili_jct=[已隐藏]')

    .replace(/x-upos-auth\s*[:=]\s*[^,\s"'}]*/gi, 'x-upos-auth=[已隐藏]')
    .replace(/auth=([A-Za-z0-9%._-]{8,})/gi, 'auth=[已隐藏]')
    .slice(0, 400);
}


export function csrfOf(cookie) {
  const hit = String(cookie || '').match(/(?:^|;\s*)bili_jct=([^;]+)/);
  return hit ? hit[1].trim() : '';
}


export const COVER_MAX_BYTES = 5 * 1024 * 1024;


export function imageKindOf(bytes) {
  const b = bytes || Buffer.alloc(0);
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return '';
}


export async function uploadCoverImage({
  cookie, csrf, coverPath,
  request = globalThis.fetch,
  now = () => Date.now(),
  timeoutMs = 120000,
  attempts = 2,
  retryDelayMs = 900
} = {}) {
  const token = csrf || csrfOf(cookie);
  if (!token) {
    return {ok: false, code: 'BILI_CSRF_MISSING', detail: '登录凭据里没有 bili_jct，封面也传不了'};
  }
  if (!coverPath || !fs.existsSync(coverPath)) return {ok: false, code: 'COVER_MISSING'};

  const bytes = await fsp.readFile(coverPath);
  if (!bytes.length) return {ok: false, code: 'COVER_EMPTY'};
  if (bytes.length > COVER_MAX_BYTES) {
    return {ok: false, code: 'COVER_TOO_LARGE',
      detail: `封面 ${bytes.length} 字节，平台上限 ${COVER_MAX_BYTES}`};
  }
  const kind = imageKindOf(bytes);
  if (!kind) {
    return {ok: false, code: 'COVER_NOT_IMAGE',
      detail: '这个文件不是 png/jpeg/webp（按文件头判的，不看扩展名）'};
  }

  let lastDetail = '';
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, retryDelayMs * attempt));
    const form = new FormData();
    form.set('cover', `data:image/${kind};base64,${bytes.toString('base64')}`);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await request(
        `${MEMBER}/x/vu/web/cover/up?ts=${now()}&csrf=${encodeURIComponent(token)}`,
        {method: 'POST', body: form, signal: ac.signal,
          headers: {cookie, referer: 'https://member.bilibili.com/platform/upload/video/frame',
            origin: 'https://member.bilibili.com', 'user-agent': UA}});
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { data = null; }
      const url = String(data?.data?.url || '');
      if (Number(data?.code) === 0 && url) return {ok: true, url, attempts: attempt + 1};
      lastDetail = scrub(data?.message || text);
    } catch (error) {
      lastDetail = scrub(error?.name === 'AbortError' ? `超时（${timeoutMs}ms）` : error?.message || error);
    } finally {
      clearTimeout(timer);
    }
  }
  return {ok: false, code: 'COVER_UPLOAD_FAILED', detail: lastDetail, attempts};
}


export function missingSubmissionFields(job, {tid = 0} = {}) {
  const missing = [];
  if (!String(job?.title || '').trim()) missing.push('title');
  if (!Array.isArray(job?.tags) || job.tags.filter(t => String(t || '').trim()).length === 0) {
    missing.push('tags');
  }
  if (!(Number(tid) > 0)) missing.push('tid');
  return missing;
}


export function createUploader({
  request = globalThis.fetch,
  now = () => Date.now(),
  timeoutMs = 120000,
  chunkRetry = 3,
  retryDelayMs = 800,
  maxTags = 10,
  onNote = null
} = {}) {
  const note = text => { try { onNote?.(text); } catch {                 } };


  async function http(url, {method = 'GET', headers = {}, body = null, retry = 2, sleep = true} = {}) {
    let lastError = null;
    for (let attempt = 0; attempt <= retry; attempt++) {
      if (sleep && attempt > 0) await new Promise(r => setTimeout(r, retryDelayMs * attempt));
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const res = await request(url, {method, headers: {...headers, 'user-agent': UA}, body, signal: ac.signal});
        const text = await res.text();
        if (res.status >= 500 || res.status === 429) {
          lastError = new Error(`HTTP ${res.status}`);
          continue;
        }
        return {ok: res.ok, status: res.status, text, headers: res.headers};
      } catch (error) {
        lastError = error;
        if (error?.name === 'AbortError') lastError = new Error(`超时（${timeoutMs}ms）`);
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError || new Error('请求失败');
  }

  function json(text) {
    try { return JSON.parse(text); } catch { return null; }
  }


  async function preupload({cookie, file, size}) {
    const params = new URLSearchParams({
      name: path.basename(file),
      size: String(size),
      r: 'upos',
      profile: 'ugcfx/bup',
      ssl: '0',
      version: '2.14.0',
      build: '2140000',
      upcdn: 'bda2',
      probe_version: '20221109'
    });
    const res = await http(`${MEMBER}/preupload?${params}`, {
      method: 'GET', headers: {cookie, referer: 'https://member.bilibili.com/platform/upload/video/frame'}
    });
    if (!res.ok) throw Object.assign(new Error(`预上传 HTTP ${res.status}`), {stage: 'preupload'});
    const data = json(res.text);
    if (!data || Number(data.OK) !== 1) {
      throw Object.assign(new Error(`预上传被拒：${scrub(data?.message || res.text)}`), {stage: 'preupload'});
    }
    const endpoint = String(Array.isArray(data.endpoint) ? data.endpoint[0] : data.endpoint || '');
    const uposUri = String(data.upos_uri || '');
    const auth = String(data.auth || '');
    const chunkSize = Number(data.chunk_size || 0);
    const bizId = Number(data.biz_id || 0);
    if (!endpoint || !uposUri || !auth || !chunkSize || !bizId) {
      throw Object.assign(new Error('预上传返回不完整（缺 endpoint/upos_uri/auth/chunk_size/biz_id）'),
        {stage: 'preupload'});
    }

    const base = endpoint.startsWith('//') ? `https:${endpoint}` : endpoint.replace(/\/$/, '');
    const uploadUrl = `${base}/${uposUri.replace(/^upos:\/\//, '')}`;
    return {uploadUrl, auth, chunkSize, bizId, uposUri, endpoint: base,
      threads: Number(data.threads || 1)};
  }


  async function createSession({uploadUrl, auth, profile = 'ugcfx/bup', size, chunkSize, bizId}) {
    const params = new URLSearchParams({
      uploads: '', output: 'json', profile,
      filesize: String(size), partsize: String(chunkSize), biz_id: String(bizId)
    });
    const res = await http(`${uploadUrl}?${params}`, {method: 'POST', headers: {'x-upos-auth': auth}});
    if (!res.ok) throw Object.assign(new Error(`建上传会话 HTTP ${res.status}`), {stage: 'session'});
    const data = json(res.text);
    if (!data || Number(data.OK) !== 1 || !data.upload_id) {
      throw Object.assign(new Error(`建上传会话失败：${scrub(data?.message || res.text)}`), {stage: 'session'});
    }
    return String(data.upload_id);
  }


  async function putChunks({file, uploadUrl, auth, uploadId, size, chunkSize}) {
    const handle = await fsp.open(file, 'r');
    const chunks = Math.ceil(size / chunkSize);
    try {
      for (let index = 0; index < chunks; index++) {
        const start = index * chunkSize;
        const endExclusive = Math.min(start + chunkSize, size);
        const length = endExclusive - start;
        const buffer = Buffer.allocUnsafe(length);
        await handle.read({buffer, offset: 0, length, position: start});
        const params = new URLSearchParams({
          partNumber: String(index + 1),
          uploadId,
          chunk: String(index),
          chunks: String(chunks),
          size: String(length),
          start: String(start),
          end: String(endExclusive),
          total: String(size)
        });
        let done = false;
        let lastError = null;
        for (let attempt = 0; attempt <= chunkRetry && !done; attempt++) {
          if (attempt > 0) await new Promise(r => setTimeout(r, retryDelayMs * attempt));
          try {
            const res = await http(`${uploadUrl}?${params}`, {
              method: 'PUT',
              headers: {'x-upos-auth': auth, 'content-length': String(length),
                'content-type': 'application/octet-stream'},
              body: buffer,
              retry: 0,
              sleep: false
            });
            if (!res.ok) { lastError = new Error(`分片 ${index + 1}/${chunks} HTTP ${res.status}`); continue; }

            const body = String(res.text || '').trim();
            if (body && !/MULTIPART_PUT_SUCCESS/i.test(body)) {
              lastError = new Error(`分片 ${index + 1}/${chunks} 回应异常：${scrub(body)}`);
              continue;
            }
            done = true;
          } catch (error) {
            lastError = error;
          }
        }
        if (!done) {
          throw Object.assign(lastError || new Error(`分片 ${index + 1}/${chunks} 失败`), {stage: 'chunk'});
        }
        note(`已传 ${index + 1}/${chunks}`);
      }
    } finally {
      await handle.close();
    }
    return chunks;
  }


  async function complete({uploadUrl, auth, uploadId, bizId, name, chunks, profile = 'ugcfx/bup'}) {
    const params = new URLSearchParams({
      output: 'json', name: String(name || ''), profile,
      uploadId, biz_id: String(bizId)
    });
    const body = JSON.stringify({
      parts: Array.from({length: chunks}, (_, i) => ({partNumber: i + 1, eTag: 'etag'}))
    });
    const res = await http(`${uploadUrl}?${params}`, {
      method: 'POST',
      headers: {'x-upos-auth': auth, 'content-type': 'application/json; charset=UTF-8'},
      body
    });
    if (!res.ok) throw Object.assign(new Error(`合并 HTTP ${res.status}`), {stage: 'complete'});
    const data = json(res.text);
    if (!data || Number(data.OK) !== 1) {
      throw Object.assign(new Error(`合并失败：${scrub(data?.message || res.text)}`), {stage: 'complete'});
    }

    const key = String(data.key || '');
    const filename = key
      ? path.basename(key).replace(/\.[^.]+$/, '')
      : path.basename(String(name || '')).replace(/\.[^.]+$/, '');
    return {filename, key, location: String(data.location || '')};
  }


  async function uploadCover({cookie, csrf, coverPath}) {
    const out = await uploadCoverImage({cookie, csrf, coverPath, request, now, timeoutMs});
    if (out.ok) return out;
    note(`封面没传上去：${out.code}${out.detail ? `（${out.detail}）` : ''}；稿件照样能提交，封面会由平台按首帧生成`);
    return out;
  }

  return {


    async upload({cookie, file, coverPath = null, profile = 'ugcfx/bup'} = {}) {
      const csrf = csrfOf(cookie);
      if (!csrf) {
        return {ok: false, code: 'BILI_CSRF_MISSING', stage: 'preflight',
          error: '登录凭据里没有 bili_jct，无法提交投稿；需要重新扫码登录'};
      }
      if (!file || !fs.existsSync(file)) {
        return {ok: false, code: 'UPLOAD_FILE_MISSING', stage: 'preflight', error: '成片文件不存在'};
      }
      const stat = await fsp.stat(file);
      if (!stat.size) return {ok: false, code: 'UPLOAD_FILE_EMPTY', stage: 'preflight', error: '成片是空文件'};

      let stage = 'preupload';
      try {
        const pre = await preupload({cookie, file, size: stat.size});
        stage = 'session';
        const uploadId = await createSession({uploadUrl: pre.uploadUrl, auth: pre.auth,
          profile, size: stat.size, chunkSize: pre.chunkSize, bizId: pre.bizId});
        stage = 'chunk';
        const chunks = await putChunks({file, uploadUrl: pre.uploadUrl, auth: pre.auth,
          uploadId, size: stat.size, chunkSize: pre.chunkSize});
        stage = 'complete';
        const done = await complete({uploadUrl: pre.uploadUrl, auth: pre.auth,
          uploadId, bizId: pre.bizId, name: path.basename(file), chunks, profile});
        const cover = await uploadCover({cookie, csrf, coverPath});
        return {ok: true, filename: done.filename, cid: pre.bizId, coverUrl: cover.ok ? cover.url : '',
          cover, chunks, bytes: stat.size, csrf};
      } catch (error) {


        return {ok: false, code: 'UPLOAD_FAILED', stage: error?.stage || stage,
          error: scrub(error?.message || error)};
      }
    },


    async submit({cookie, csrf, filename, cid, title, desc = '', tags = [], tid,
      coverUrl = '', copyright = 1, dynamic = '', noReprint = 1} = {}) {
      const token = csrf || csrfOf(cookie);
      if (!token) throw new Error('BILI_CSRF_MISSING');
      const tagList = (Array.isArray(tags) ? tags : [])
        .map(t => String(t || '').trim()).filter(Boolean).slice(0, maxTags);
      const videos = [{filename: String(filename), title: String(title || '').slice(0, 80),
        desc: '', cid: Number(cid) || 0}];
      const body = {
        videos,
        title: String(title || '').slice(0, 80),
        copyright: Number(copyright) || 1,
        tid: Number(tid) || 0,
        tag: tagList.join(','),
        desc_format_id: 9999,
        desc: String(desc || '').slice(0, 2000),
        dynamic: String(dynamic || ''),
        recreate: -1,

        no_reprint: Number(noReprint) || 1,
        interactive: 0,
        act_reserve_create: 0,
        dolby: 0,
        lossless_music: 0,
        up_selection_reply: false,
        up_close_reply: false,
        up_close_danmu: false,
        web_os: 3,
        subtitle: {open: 0, lan: ''},
        ...(coverUrl ? {cover: String(coverUrl)} : {})
      };
      const res = await http(`${MEMBER}/x/vu/web/add/v3?ts=${now()}&csrf=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: {cookie, 'content-type': 'application/json',
          referer: 'https://member.bilibili.com/platform/upload/video/frame'},
        body: JSON.stringify(body)
      });
      const data = json(res.text) || {};
      const code = Number(data.code);
      if (code !== 0) {

        return {ok: false, rejected: true, code: `BILI_SUBMIT_${code || res.status}`,
          error: scrub(data.message || res.text)};
      }
      const bv = String(data.data?.bvid || '');
      if (!bv) {

        return {ok: false, rejected: false, code: 'BILI_NO_BVID',
          error: '平台回应成功但没有返回 BV 号'};
      }
      return {ok: true, bv, aid: String(data.data?.aid || '')};
    },


    async whoami({cookie} = {}) {
      const res = await http('https://api.bilibili.com/x/web-interface/nav', {
        method: 'GET', headers: {cookie, referer: 'https://www.bilibili.com/'}
      });
      const data = json(res.text) || {};
      const d = data.data || {};
      return {loggedIn: Number(data.code) === 0 && d.isLogin === true,
        mid: String(d.mid || ''), uname: String(d.uname || ''), code: Number(data.code)};
    }
  };
}