


import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const API = 'https://commons.wikimedia.org/w/api.php';
const UA = 'XiaofeilongBot/1.0 (local panel; contact: owner)';
const EXT_BY_TYPE = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
export const MAX_PUBLIC_BYTES = 5 * 1024 * 1024;

const stripTags = value => String(value || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();

export class PublicImageLibrary {
  constructor({ root, fetchImpl = null, now = () => Date.now(), maxBytes = MAX_PUBLIC_BYTES } = {}) {
    this.root = root;
    this.fetch = fetchImpl || ((...args) => fetch(...args));
    this.now = now;
    this.maxBytes = maxBytes;
    this.dir = path.join(root, 'data', 'qzone-assets', 'public');
    this.cache = new Map();
  }

  #url(params) {
    const search = new URLSearchParams({ format: 'json', origin: '*', ...params });
    return `${API}?${search}`;
  }

  async #json(url) {
    let response;
    try {
      response = await this.fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    } catch {

      throw Error('PUBLIC_LIBRARY_UNREACHABLE: 这台机器现在连不上维基共享资源，公开图库取不到图，换视频抽帧或自己画一张。');
    }
    if (!response.ok) throw Error('PUBLIC_LIBRARY_HTTP_' + response.status);
    return response.json();
  }


  async search(query, { limit = 6, width = 1280 } = {}) {
    const text = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!text) throw Error('PUBLIC_QUERY_EMPTY');
    const data = await this.#json(this.#url({
      action: 'query', generator: 'search', gsrsearch: text, gsrnamespace: '6',
      gsrlimit: String(Math.max(1, Math.min(12, Number(limit) || 6))),
      prop: 'imageinfo', iiprop: 'url|size|extmetadata', iiurlwidth: String(Math.max(320, Math.min(2000, Number(width) || 1280)))
    }));
    const pages = Object.values(data?.query?.pages || {});
    const out = [];
    for (const page of pages) {
      const info = page?.imageinfo?.[0];
      if (!info?.url) continue;
      const meta = info.extmetadata || {};
      const type = String(info.mime || '');
      if (!EXT_BY_TYPE[type]) continue;
      if (Number(info.size) > this.maxBytes) continue;
      const license = stripTags(meta.LicenseShortName?.value) || '未标注';

      if (/fair use|non[- ]free|著作权所有|all rights reserved/i.test(license)) continue;
      out.push({
        id: 'commons-' + page.pageid,
        title: stripTags(page.title).replace(/^File:/i, ''),
        description: stripTags(meta.ImageDescription?.value).slice(0, 200),
        artist: stripTags(meta.Artist?.value).slice(0, 80),
        license,
        credit: stripTags(meta.Credit?.value).slice(0, 120),
        pageUrl: `https://commons.wikimedia.org/?curid=${page.pageid}`,
        fileUrl: info.url,
        thumbUrl: info.thumburl || info.url,
        width: Number(info.width) || 0,
        height: Number(info.height) || 0,
        bytes: Number(info.size) || 0,
        mime: type
      });
    }
    this.cache.set(text, out);
    return out.slice(0, Math.max(1, Math.min(12, Number(limit) || 6)));
  }


  async download(candidate) {
    if (!candidate?.thumbUrl && !candidate?.fileUrl) throw Error('PUBLIC_IMAGE_INVALID');
    const url = candidate.thumbUrl || candidate.fileUrl;
    const response = await this.fetch(url, { headers: { 'User-Agent': UA } });
    if (!response.ok) throw Error('PUBLIC_IMAGE_HTTP_' + response.status);
    const type = String(response.headers?.get?.('content-type') || candidate.mime || '').split(';')[0].trim();
    const extension = EXT_BY_TYPE[type];
    if (!extension) throw Error('PUBLIC_IMAGE_FORMAT_REJECTED');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > this.maxBytes) throw Error('PUBLIC_IMAGE_TOO_LARGE');
    fs.mkdirSync(this.dir, { recursive: true });
    const id = createHash('sha256').update(bytes).digest('hex').slice(0, 24);
    const file = path.join(this.dir, `${id}.${extension}`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
    const sidecar = {
      id, file, bytes: bytes.length, mime: type, downloadedAt: this.now(),
      title: candidate.title || '', artist: candidate.artist || '', license: candidate.license || '未标注',
      pageUrl: candidate.pageUrl || '', fileUrl: candidate.fileUrl || ''
    };
    fs.writeFileSync(path.join(this.dir, `${id}.json`), JSON.stringify(sidecar, null, 2));
    return { ...sidecar, path: file, sourceLabel: `维基共享资源 · ${candidate.license || '未标注'}` };
  }


  async pick(query, { limit = 4 } = {}) {
    const candidates = await this.search(query, { limit });
    for (const candidate of candidates) {
      try { return { ...(await this.download(candidate)), candidate }; }
      catch {                          }
    }
    throw Error('PUBLIC_IMAGE_NOT_FOUND');
  }
}
