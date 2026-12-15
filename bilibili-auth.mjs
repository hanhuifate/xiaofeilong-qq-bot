


import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const QRCode = require('./vendor/qrcode/index.js');
const ECL = require('./vendor/qrcode/QRErrorCorrectLevel.js');

const PASSPORT = 'https://passport.bilibili.com';
const API = 'https://api.bilibili.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';


export const POLL = {
  0: 'confirmed',
  86038: 'expired',
  86090: 'scanned',
  86101: 'waiting'
};

const clean = value => String(value || '')
  .replace(/SESSDATA=[^;\s]+/gi, 'SESSDATA=[已隐藏]')
  .replace(/bili_jct=[^;\s]+/gi, 'bili_jct=[已隐藏]')
  .replace(/https?:\/\/\S+/g, '[链接已隐藏]')
  .slice(0, 200);
const error = message => new Error(clean(message));


export function qrMatrix(text, { errorCorrectLevel = ECL.M } = {}) {
  const qr = new QRCode(0, errorCorrectLevel);
  qr.addData(String(text));
  qr.make();
  const size = qr.getModuleCount();
  const rows = [];
  for (let r = 0; r < size; r++) {
    let line = '';
    for (let c = 0; c < size; c++) line += qr.isDark(r, c) ? '1' : '0';
    rows.push(line);
  }
  return { size, rows };
}


export function cookiesFromSetCookie(lines) {
  const out = new Map();
  for (const line of lines || []) {
    const head = String(line).split(';')[0];
    const at = head.indexOf('=');
    if (at > 0) out.set(head.slice(0, at).trim(), head.slice(at + 1).trim());
  }
  return out;
}


export function cookiesFromUrl(value) {
  const out = new Map();
  try {
    const url = new URL(String(value));
    for (const [key, item] of url.searchParams) {
      if (/^(SESSDATA|bili_jct|DedeUserID|DedeUserID__ckMd5|sid)$/i.test(key)) out.set(key, item);
    }
  } catch {                                                }
  return out;
}

export function cookieHeader(map) {
  return [...map].map(([key, value]) => `${key}=${value}`).join('; ');
}


export function normalizeCookie(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (/^[^=;\s]+=[^;]+(\s*;\s*[^=;\s]+=[^;]+)*$/.test(text) && /SESSDATA=/i.test(text)) {
    return text.split(';').map(x => x.trim()).filter(Boolean).join('; ');
  }
  if (/^SESSDATA=/i.test(text)) return text;

  if (/^[0-9A-Za-z%*._-]{20,}$/.test(text)) return 'SESSDATA=' + text;
  return '';
}

export class BiliAuth {
  constructor(root, { fetch: request = globalThis.fetch, now = Date.now, sessionPath } = {}) {
    this.root = root;
    this.fetch = request;
    this.now = now;
    this.file = sessionPath || path.join(root, 'data/bili-session.json');
    this.cached = null;
    this.cacheAt = 0;
    this.pending = null;
    this.qrKeys = new Map();
    this.generatedAt = [];
    this.polls = new Map();
  }

  read() {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      return value?.schemaVersion === 1 && value.cookie ? value : null;
    } catch { return null; }
  }

  save(session) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(session, null, 2), { mode: 0o600 });
    fs.renameSync(temp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch {                                                              }
  }

  clear() {
    try { fs.unlinkSync(this.file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    this.cached = null; this.cacheAt = 0;
  }

  async #json(url, init = {}) {
    const response = await this.fetch(url, {
      ...init,
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', ...(init.headers || {}) },
      signal: AbortSignal.timeout(8000)
    });
    const value = await response.json().catch(() => ({}));
    return { response, value };
  }


  async generate() {
    const recent = this.generatedAt.filter(at => this.now() - at < 10 * 60000);
    if (recent.length >= 5) throw error('生成二维码过于频繁，请等几分钟再试');
    this.generatedAt = recent;
    const { response, value } = await this.#json(`${PASSPORT}/x/passport-login/web/qrcode/generate`);
    if (!response.ok) throw error('B站登录服务暂时不可用（HTTP ' + response.status + '）');
    if (value?.code !== 0 || !value?.data?.qrcode_key) throw error('B站没有返回二维码：' + (value?.message || '未知原因'));
    const key = String(value.data.qrcode_key);
    const loginUrl = String(value.data.url || '');
    this.qrKeys.set(key, this.now() + 180000);
    this.generatedAt.push(this.now());
    return {
      key,
      matrix: qrMatrix(loginUrl),

      expiresAt: new Date(this.now() + 180000).toISOString(),
      expiresInSeconds: 180
    };
  }


  async poll(key) {
    const text = String(key || '');
    if (!/^[0-9a-f]{16,64}$/i.test(text)) throw error('二维码标识无效，请重新生成');
    const until = this.qrKeys.get(text);
    if (!until || this.now() > until) {
      this.qrKeys.delete(text);
      return { state: 'expired', message: '二维码已过期，请重新生成。' };
    }
    const last = this.polls.get(text) || 0;
    if (this.now() - last < 700) return { state: 'waiting', message: '正在轮询…', throttled: true };
    this.polls.set(text, this.now());

    const { response, value } = await this.#json(
      `${PASSPORT}/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(text)}`
    );
    if (!response.ok) throw error('B站登录服务暂时不可用（HTTP ' + response.status + '）');
    if (value?.code !== 0) throw error('B站返回异常：' + (value?.message || value?.code));
    const code = Number(value?.data?.code);
    const state = POLL[code] || 'unknown';

    if (state === 'waiting') return { state, message: '等待扫码。' };
    if (state === 'scanned') return { state, message: '已扫码，请在手机上确认登录。' };
    if (state === 'expired') {
      this.qrKeys.delete(text);
      return { state, message: '二维码已过期，请重新生成。' };
    }
    if (state !== 'confirmed') return { state: 'unknown', message: 'B站返回了未预期的状态：' + code };

    const fromHeader = cookiesFromSetCookie(response.headers?.getSetCookie?.() || []);
    const fromUrl = cookiesFromUrl(value?.data?.url);
    const merged = new Map([...fromUrl, ...fromHeader]);
    if (!merged.get('SESSDATA')) throw error('B站已确认登录，但没有拿到登录凭据，请重试');
    const session = {
      schemaVersion: 1,
      cookie: cookieHeader(merged),
      mid: String(merged.get('DedeUserID') || ''),
      savedAt: new Date(this.now()).toISOString(),
      source: 'qrcode'
    };
    this.qrKeys.delete(text);
    this.polls.delete(text);
    const verified = await this.#verify(session);
    if (!verified.loggedIn) throw error('B站返回的登录态无法通过校验，请重新扫码');
    this.save({ ...session, ...verified.account });
    this.cached = null; this.cacheAt = 0;
    return { state: 'confirmed', message: 'B站登录成功。', account: verified.account };
  }

  async #verify(session) {
    const { response, value } = await this.#json(`${API}/x/web-interface/nav`, {
      headers: { Cookie: session.cookie }
    }).catch(e => ({ response: null, value: null, error: e }));
    if (!response) return { loggedIn: false, account: null, unreachable: true };
    const data = value?.data;
    if (!response.ok || !data?.isLogin) return { loggedIn: false, account: null };
    return {
      loggedIn: true,
      account: {
        mid: String(data.mid || session.mid || ''),
        uname: String(data.uname || ''),
        level: Number(data.level_info?.current_level) || 0,
        vip: Number(data.vipStatus) > 0,
        coins: Number(data.money) || 0
      }
    };
  }

  async status({ force = false } = {}) {
    if (this.pending) return this.pending;
    if (!force && this.cached && this.now() - this.cacheAt < 60000) return this.cached;
    const pending = (async () => {
      const session = this.read();
      if (!session) return { state: 'anonymous', description: 'B站未登录。可扫码登录，或粘贴已有的 SESSDATA。', account: null };
      const check = await this.#verify(session);
      if (check.unreachable) {

        return {
          state: 'unknown', description: '无法连接 B站校验登录态，凭据仍保留。',
          account: { mid: session.mid, uname: session.uname, masked: maskMid(session.mid) },
          savedAt: session.savedAt, source: session.source
        };
      }
      if (!check.loggedIn) return { state: 'expired', description: 'B站的登录态已失效，请重新扫码。', account: null, savedAt: session.savedAt };
      return {
        state: 'logged_in', description: 'B站已登录，只读接口可用。',
        account: { ...check.account, masked: maskMid(check.account.mid) },
        savedAt: session.savedAt, source: session.source
      };
    })();
    this.pending = pending;
    try { this.cached = await pending; this.cacheAt = this.now(); return this.cached; }
    finally { if (this.pending === pending) this.pending = null; }
  }


  async importCookie(raw) {
    const cookie = normalizeCookie(raw);
    if (!cookie) throw error('没有识别到有效的 SESSDATA');
    const session = { schemaVersion: 1, cookie, mid: '', savedAt: new Date(this.now()).toISOString(), source: 'cookie' };
    const verified = await this.#verify(session);
    if (!verified.loggedIn) throw error('这段凭据无法登录 B站，可能已失效');
    this.save({ ...session, ...verified.account });
    this.cached = null; this.cacheAt = 0;
    return { state: 'confirmed', message: 'B站登录成功。', account: verified.account };
  }

  async act(action, body = {}) {
    switch (action) {
      case 'qr-generate': return this.generate();
      case 'qr-poll': return this.poll(body.key);
      case 'import-cookie': return this.importCookie(body.cookie || body.sessdata);
      case 'verify': return this.status({ force: true });
      case 'logout': {
        const existed = !!this.read();
        this.clear();
        return { ok: true, message: existed ? '已退出 B站登录，凭据已删除。' : '本来就没有登录。' };
      }
      default: throw error('未知的 B站登录操作');
    }
  }


  cookieHeader() {
    return this.read()?.cookie || '';
  }
}


function maskMid(mid) {
  const text = String(mid || '');
  if (text.length <= 4) return text;
  return text.slice(0, 2) + '****' + text.slice(-2);
}
