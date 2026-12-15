


import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn as defaultSpawn} from 'node:child_process';
import {bundledFfmpeg, pathFfmpeg} from './ffmpeg.mjs';

const UA = 'xiaofeilong-studio/1.0 (+sfx search; contact: owner)';
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_MAX_SECONDS = 8;
const MIN_BYTES = 1500;


export const SFX_QUERY_HINTS = {
  盖章: 'stamp',
  红章: 'stamp',
  印章: 'stamp',
  碎裂: 'glass break',
  碎: 'glass break',
  玻璃: 'glass shatter',
  风声: 'whoosh',
  转场: 'whoosh transition',
  呼啸: 'whoosh',
  打字: 'typewriter',
  键盘: 'keyboard click',
  点击: 'ui click',
  咔: 'ui click',
  提示音: 'ui notification',
  提示: 'ui beep',
  错误: 'error buzzer',
  失败: 'error buzzer',
  成功: 'success chime',
  弹出: 'ui pop',
  卡片: 'card swipe',
  快门: 'camera shutter',
  砰: 'impact boom',
  咚: 'deep thud',
  撞击: 'impact hit',
  上升: 'riser sweep',
  故障: 'glitch static',
  电流: 'electric buzz',
  纸张: 'paper flip',
  翻页: 'page turn',
  掉落: 'item drop',
  铃声: 'notification ding',
  叮: 'ding',
  心跳: 'heartbeat',
  鼓点: 'drum hit',
  打字机: 'typewriter',
  刹车: 'brake screech',
  雨: 'rain ambience',
  风: 'wind ambience',
};

export const SFX_LICENSE_TEXT = {
  cc0: 'CC0（可以商用、不用署名，但我们仍然记来源）',
  by: 'CC BY（可以商用，但必须署名）',
  'by-nc': 'CC BY-NC（不许商用，做片子别用）',
  pixabay: 'Pixabay 内容许可（可以商用、不用署名）',
  'sampling+': 'Sampling+（老许可，要署名）',
};


export function queryFor(input) {
  const raw = String(input || '').trim();
  if (!raw) return {q: '', hint: ''};
  if (SFX_QUERY_HINTS[raw]) return {q: SFX_QUERY_HINTS[raw], hint: raw};
  const hit = Object.keys(SFX_QUERY_HINTS)
    .filter(k => raw.includes(k))
    .sort((a, b) => b.length - a.length)[0];
  if (hit) return {q: SFX_QUERY_HINTS[hit], hint: hit};
  return {q: raw.replace(/\s+/g, ' '), hint: ''};
}

function asNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}


export function durationOf(row) {
  const ms = asNumber(row?.duration_ms);
  if (ms > 0) return ms / 1000;
  const sec = asNumber(row?.duration);
  return sec > 0 ? sec : 0;
}


export function rankResults(rows, {maxSeconds = DEFAULT_MAX_SECONDS, targetSeconds = 1.2} = {}) {
  const clean = rows.filter(r => r && r.url && durationOf(r) > 0 && durationOf(r) <= maxSeconds);
  const score = r => {
    const d = durationOf(r);
    const durFit = 1 - Math.min(1, Math.abs(d - targetSeconds) / Math.max(targetSeconds, 0.5));
    const dl = asNumber(r.downloads) + asNumber(r.likes) * 0.5;
    const popularity = dl > 0 ? Math.log10(1 + dl) : 0;
    const clean0 = String(r.license || '').toLowerCase() === 'cc0' ? 1 : 0;
    return clean0 * 2 + durFit * 2 + popularity;
  };
  return clean
    .slice()
    .sort((a, b) => {
      const d = score(b) - score(a);
      if (Math.abs(d) > 1e-9) return d;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
}

async function getJson(url, {fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, headers = {}} = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {headers: {'user-agent': UA, ...headers}, signal: ctl.signal});
    const text = await res.text();
    if (!res.ok) {
      let code = '';
      try { code = JSON.parse(text)?.code || ''; } catch {               }
      return {ok: false, status: res.status, code, body: text.slice(0, 300)};
    }
    try {
      return {ok: true, status: res.status, json: JSON.parse(text)};
    } catch {
      return {ok: false, status: res.status, code: 'BAD_JSON', body: text.slice(0, 200)};
    }
  } catch (err) {
    return {ok: false, status: 0, code: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK', body: String(err?.message || err)};
  } finally {
    clearTimeout(timer);
  }
}


export async function searchOpenverse({query, license = 'cc0', limit = 8, source, fetchImpl, timeoutMs} = {}) {
  const params = new URLSearchParams({
    q: String(query || ''),
    page_size: String(Math.max(1, Math.min(20, limit))),
    fields: 'id,title,url,license,license_url,attribution,creator,provider,source,duration,filetype,foreign_landing_url',
  });
  if (license && license !== 'any') params.set('license', license);
  if (source) params.set('source', source);
  const out = await getJson(`https://api.openverse.org/v1/audio/?${params}`, {fetchImpl, timeoutMs});
  if (!out.ok) return {ok: false, code: `OPENVERSE_${out.code || out.status}`, detail: out.body || ''};
  const rows = (out.json?.results || []).map(r => ({
    id: `openverse:${r.id}`,
    provider: 'openverse',
    title: r.title || '',
    creator: r.creator || '',
    duration_ms: r.duration,
    license: r.license || '',
    licenseUrl: r.license_url || '',
    attribution: r.attribution || '',
    page: r.foreign_landing_url || '',
    url: r.url || '',
    origin: r.source || r.provider || '',
    downloads: 0,
  }));
  return {ok: true, rows, total: out.json?.result_count || rows.length};
}


export async function searchFreesound({query, token, license = 'cc0', limit = 8, maxSeconds = DEFAULT_MAX_SECONDS, fetchImpl, timeoutMs} = {}) {
  if (!token) return {ok: false, code: 'FREESOUND_NO_TOKEN'};
  const filter = [];
  if (license === 'cc0') filter.push('license:"Creative Commons 0"');
  else if (license === 'by') filter.push('license:"Attribution"');
  filter.push(`duration:[0.1 TO ${Math.max(0.5, maxSeconds)}]`);
  const params = new URLSearchParams({
    query: String(query || ''),
    filter: filter.join(' '),
    fields: 'id,name,previews,duration,license,username,url,num_downloads,avg_rating,num_ratings',
    page_size: String(Math.max(1, Math.min(20, limit))),
    token: String(token),
  });
  const out = await getJson(`https://freesound.org/apiv2/search/text/?${params}`, {fetchImpl, timeoutMs});
  if (!out.ok) return {ok: false, code: `FREESOUND_${out.code || out.status}`, detail: out.body || ''};
  const rows = (out.json?.results || []).map(r => ({
    id: `freesound:${r.id}`,
    provider: 'freesound',
    title: r.name || '',
    creator: r.username || '',
    duration: r.duration,
    license: /creative commons 0/i.test(String(r.license || '')) ? 'cc0' : 'by',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
    attribution: `"${r.name}" by ${r.username} (freesound.org/s/${r.id})`,
    page: `https://freesound.org/s/${r.id}/`,
    url: r.previews?.['preview-hq-mp3'] || r.previews?.['preview-lq-mp3'] || '',
    origin: 'freesound',
    downloads: r.num_downloads,
    rating: r.avg_rating,
    votes: r.num_ratings,
  }));
  return {ok: true, rows};
}


export const PIXABAY_NO_AUDIO_API_NOTE =
  'Pixabay 官方 API 只有图片（/api/）和视频（/api/videos/），没有音效接口；网页版在 Cloudflare 后面，'
  + '换 safari 指纹实测三次只成一次。所以这条路不走，音效用 Freesound / Mixkit / Kenney / Openverse。';

export async function searchPixabay({query, key, limit = 8, fetchImpl, timeoutMs} = {}) {
  return {ok: false, code: 'PIXABAY_NO_AUDIO_API', detail: PIXABAY_NO_AUDIO_API_NOTE};
}

function providersOf(cfg = {}) {
  const s = cfg.studioSfx || {};
  const wanted = Array.isArray(s.providers) && s.providers.length ? s.providers : ['openverse', 'freesound', 'pixabay'];
  return wanted.map(String);
}


const QUERY_NOISE = new Set(['sound', 'sounds', 'sfx', 'audio', 'effect', 'effects', 'noise', 'clip', 'sample']);

export function expandQueries(query, {maxWords = 3} = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const words = q.split(/\s+/).filter(Boolean);
  const list = [q];
  if (words.length > 1) {
    for (const w of words.slice(0, maxWords)) {
      if (!list.includes(w) && w.length > 2 && !QUERY_NOISE.has(w.toLowerCase())) list.push(w);
    }
    const pair = words.slice(0, 2).join(' ');
    if (pair !== q) list.splice(1, 0, pair);
  }
  return list;
}


export async function searchSfx({query, cfg = {}, limit = 8, maxSeconds = DEFAULT_MAX_SECONDS, license, providers, fetchImpl, timeoutMs} = {}) {
  const raw = String(query || '').trim();
  if (!raw) return {ok: false, code: 'SFX_QUERY_EMPTY'};

  const mapped = queryFor(raw);
  const q = mapped.q || raw;
  const s = cfg.studioSfx || {};
  const lic = String(license || s.license || 'cc0');
  const list = providers || providersOf(cfg);
  const source = s.openverseSource === null ? '' : String(s.openverseSource || 'freesound');
  const notes = [];
  const rows = [];
  const tried = [];

  const want = Math.max(3, Math.min(20, limit));


  const ask = Math.min(20, Math.max(want * 3, 12));
  for (const name of list) {
    if (name === 'openverse') {
      let got = 0;
      for (const variant of expandQueries(q)) {
        if (got >= want) break;
        const out = await searchOpenverse({query: variant, license: lic, limit: ask, source, fetchImpl, timeoutMs});
        tried.push({provider: 'openverse', query: variant, ok: out.ok, rows: out.ok ? out.rows.length : 0});
        if (out.ok && out.rows.length) { rows.push(...out.rows); got += out.rows.length; }
        else if (!out.ok) { notes.push(`Openverse 这次没搜成：${out.code}`); break; }
      }
      if (got) notes.push(`Openverse 搜到 ${got} 条（CC 音频聚合，不用 key）`);
    } else if (name === 'freesound') {
      const out = await searchFreesound({query: q, token: s.freesoundToken || process.env.FREESOUND_TOKEN || '', license: lic, limit: want, maxSeconds, fetchImpl, timeoutMs});
      if (out.ok) { rows.push(...out.rows); notes.push(`Freesound 搜到 ${out.rows.length} 条`); }
      else if (out.code === 'FREESOUND_NO_TOKEN') notes.push('Freesound 没配 token，跳过了（免费申请一个 token 就能用，标注最准）');
      else notes.push(`Freesound 这次没搜成：${out.code}`);
    } else if (name === 'pixabay') {
      const out = await searchPixabay({query: q, key: s.pixabayKey || process.env.PIXABAY_KEY || '', limit: want, fetchImpl, timeoutMs});
      if (out.ok) { rows.push(...out.rows); notes.push(`Pixabay 搜到 ${out.rows.length} 条`); }
      else if (out.code === 'PIXABAY_NO_AUDIO_API') notes.push(`Pixabay 跳过了：${PIXABAY_NO_AUDIO_API_NOTE}`);
      else notes.push(`Pixabay 这次没搜成：${out.code}`);
    } else {
      notes.push(`不认识这个来源：${name}`);
    }
  }
  const ranked = rankResults(rows, {maxSeconds});
  if (!ranked.length) return {ok: false, code: 'SFX_NO_RESULTS', notes, searched: rows.length, tried};
  return {ok: true, query: q, license: lic, results: ranked.slice(0, limit), notes, searched: rows.length, tried};
}

export function safeSlug(text, fallback = 'sfx') {
  const s = String(text || '')
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .toLowerCase()
    .slice(0, 40);
  return s || fallback;
}


export function findFfmpeg({cfg = {}, exists = p => { try { return fs.statSync(p).isFile(); } catch { return false; } }} = {}) {
  const wanted = [cfg?.studioAudio?.ffmpeg, cfg?.ffmpeg, ...(bundledFfmpeg() || []), ...(pathFfmpeg() || [])]
    .flat().filter(p => typeof p === 'string' && p.trim());
  return wanted.find(p => exists(String(p))) || 'ffmpeg';
}


export function wavSecondsOf(file, fsys = fs) {
  let buf;
  try { buf = fsys.readFileSync(file); } catch { return 0; }
  if (buf.length < 44) return 0;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return 0;
  let off = 12;
  let byteRate = 0;
  let dataBytes = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ' && size >= 16 && body + 16 <= buf.length) {
      byteRate = buf.readUInt32LE(body + 8);
    } else if (id === 'data') {
      dataBytes = size > 0 && size !== 0xffffffff ? size : Math.max(0, buf.length - body);
      break;
    }
    off = body + size + (size % 2);
  }
  if (!byteRate || !dataBytes) return 0;
  return dataBytes / byteRate;
}

const wavSeconds = wavSecondsOf;

function runFfmpeg(ffmpeg, args, {spawnImpl = defaultSpawn, timeoutMs = 60000} = {}) {
  return new Promise(resolve => {
    let done = false;
    const child = spawnImpl(ffmpeg, args, {windowsHide: true});
    let err = '';
    child.stderr?.on('data', d => { err += String(d).slice(0, 400); });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {            }
      resolve({ok: false, code: 'FFMPEG_TIMEOUT', err});
    }, timeoutMs);
    child.on('error', e => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ok: false, code: 'FFMPEG_SPAWN_FAILED', err: String(e?.message || e)});
    });
    child.on('close', code => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(code === 0 ? {ok: true} : {ok: false, code: 'FFMPEG_FAILED', err});
    });
  });
}

export function creditsPath(dir) {
  return path.join(dir, 'sfx-credits.json');
}

export function readCredits(dir, fsys = fs) {
  try {
    const raw = JSON.parse(fsys.readFileSync(creditsPath(dir), 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function appendCredit(dir, credit, fsys = fs) {
  const all = readCredits(dir, fsys).filter(c => !(c.id === credit.id && c.file === credit.file));
  all.push(credit);
  fsys.writeFileSync(creditsPath(dir), JSON.stringify(all, null, 2) + '\n', 'utf8');
  return all;
}

export function creditLine(credit) {
  const lic = SFX_LICENSE_TEXT[String(credit.license || '').toLowerCase()] || credit.license || '';
  return `${credit.title || credit.id}｜${credit.creator || '佚名'}｜${credit.provider}｜${lic}${credit.page ? `｜${credit.page}` : ''}`;
}


export async function downloadSfx({result, dir, cfg = {}, ffmpeg, fetchImpl, fsys = fs, spawnImpl, timeoutMs = DEFAULT_TIMEOUT_MS} = {}) {
  if (!result?.url) return {ok: false, code: 'SFX_NO_URL'};
  const outFile = plannedFile({dir, id: result.id, provider: result.provider, title: result.title});
  if (fsys.existsSync(outFile) && fsys.statSync(outFile).size > MIN_BYTES) {
    return {ok: true, file: outFile, rel: `audio/${path.basename(outFile)}`, seconds: wavSeconds(outFile, fsys), cached: true, credits: null};
  }

  const got = await getBuffer(String(result.url), {fetchImpl, timeoutMs});
  if (!got.ok) return {ok: false, code: got.code, detail: got.detail};
  if (got.bytes.length < MIN_BYTES) return {ok: false, code: 'SFX_TOO_SMALL', detail: `${got.bytes.length} B`};

  const ext = /\.(mp3|wav|ogg|m4a|flac)(\?|$)/i.exec(String(result.url))?.[1]?.toLowerCase() || 'mp3';
  const tmp = path.join(dir, `.dl-${String(result.id || 'x').replace(/[^a-z0-9]+/gi, '-').slice(-24)}.${ext}`);
  try { fsys.mkdirSync(dir, {recursive: true}); } catch {             }
  fsys.writeFileSync(tmp, got.bytes);
  try {
    return await installSfxFile({srcFile: tmp, dir, cfg, ffmpeg, fsys, spawnImpl, result});
  } finally {
    try { fsys.rmSync(tmp); } catch {             }
  }
}


export function plannedFile({dir, id, provider, title} = {}) {
  const rawId = String(id || '');

  const bare = rawId.replace(/^(openverse|freesound|pixabay|mixkit|kenney|fs|px|mk|kn):/i, '');
  const words = `${safeSlug(bare, 'key')}-${safeSlug(title || rawId, 'sfx')}`
    .split('-')
    .filter(Boolean);
  const seen = new Set();
  const kept = [];
  for (const w of words) {
    const low = w.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    kept.push(w);
  }
  let body = kept.join('-') || 'sfx';


  const needsHash = bare.length > 40 || body.length > 72;
  if (needsHash) {
    const h = createHash('sha1').update(rawId).digest('hex').slice(0, 6);
    body = `${body.slice(0, body.length > 60 ? 60 : body.length)}-${h}`;
  }
  return path.join(dir, `sfx-${safeSlug(provider || 'web', 'web')}-${body}.wav`);
}


export async function installSfxFile({srcFile, dir, result = {}, cfg = {}, ffmpeg, fsys = fs, spawnImpl} = {}) {
  if (!srcFile) return {ok: false, code: 'SFX_NO_SOURCE'};
  const outFile = plannedFile({dir, id: result.id, provider: result.provider, title: result.title});
  if (fsys.existsSync(outFile) && fsys.statSync(outFile).size > MIN_BYTES) {
    return {ok: true, file: outFile, rel: `audio/${path.basename(outFile)}`, seconds: wavSeconds(outFile, fsys), cached: true, credits: null};
  }
  try { fsys.mkdirSync(dir, {recursive: true}); } catch {             }
  const ff = ffmpeg || findFfmpeg({cfg});
  const run = await runFfmpeg(ff, ['-v', 'error', '-i', srcFile, '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', '-y', outFile], {spawnImpl});
  if (!run.ok) {
    try { fsys.rmSync(outFile); } catch {           }
    return {ok: false, code: run.code, detail: String(run.err || '').slice(0, 300)};
  }
  if (!fsys.existsSync(outFile)) return {ok: false, code: 'SFX_NO_OUTPUT'};
  const seconds = wavSeconds(outFile, fsys);
  const credit = {
    id: result.id || '',
    file: `audio/${path.basename(outFile)}`,
    provider: result.provider || '',
    origin: result.origin || '',
    title: result.title || '',
    creator: result.creator || '',
    license: result.license || '',
    licenseUrl: result.licenseUrl || '',
    page: result.page || '',
    url: result.url || '',
    seconds: Number(seconds.toFixed(3)),
    bytes: fsys.statSync(outFile).size,
    at: new Date().toISOString(),
  };
  appendCredit(dir, credit, fsys);
  return {ok: true, file: outFile, rel: `audio/${path.basename(outFile)}`, seconds, bytes: credit.bytes, credits: credit};
}

async function getBuffer(url, {fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS} = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {headers: {'user-agent': UA}, signal: ctl.signal});
    if (!res.ok) return {ok: false, code: `SFX_HTTP_${res.status}`, detail: ''};
    const buf = Buffer.from(await res.arrayBuffer());
    return {ok: true, bytes: buf};
  } catch (err) {
    return {ok: false, code: err?.name === 'AbortError' ? 'SFX_TIMEOUT' : 'SFX_NETWORK', detail: String(err?.message || err)};
  } finally {
    clearTimeout(timer);
  }
}


export function libraryRoots({cfg = {}, root = process.cwd()} = {}) {
  const s = cfg.studioSfx || {};
  return [s.libraryDir, path.join(root, 'assets', 'sfx'), "./runtime/optional/DafeilongAssets/sfx"].filter(Boolean);
}

export function listLibrary({roots, fsys = fs} = {}) {
  const out = [];
  for (const root of roots || []) {
    let names = [];
    try { names = fsys.readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (!/\.(wav|mp3|m4a|ogg|flac)$/i.test(name)) continue;
      const file = path.join(root, name);
      let bytes = 0;
      try { bytes = fsys.statSync(file).size; } catch { continue; }
      out.push({name, file, root, bytes});
    }
  }
  return out;
}


export async function importFromLibrary({name, dir, roots, license = 'unknown', author = '', source = '', fsys = fs} = {}) {
  const wanted = String(name || '').trim();
  if (!wanted) return {ok: false, code: 'SFX_NAME_EMPTY'};
  const all = listLibrary({roots, fsys});
  const hit = all.find(x => x.name === wanted) || all.find(x => x.name.toLowerCase() === wanted.toLowerCase())
    || all.find(x => x.name.toLowerCase().includes(wanted.toLowerCase()));
  if (!hit) return {ok: false, code: 'SFX_LIBRARY_MISS', available: all.map(x => x.name).slice(0, 20)};
  const outName = `sfxlib-${safeSlug(path.basename(hit.name, path.extname(hit.name)), 'sfx')}${path.extname(hit.name).toLowerCase()}`;
  const outFile = path.join(dir, outName);
  if (!fsys.existsSync(outFile)) fsys.copyFileSync(hit.file, outFile);
  appendCredit(dir, {
    id: `library:${hit.name}`,
    file: `audio/${outName}`,
    provider: 'library',
    title: hit.name,
    creator: author || '主人素材库',
    license,
    licenseUrl: '',
    page: source || '',
    url: hit.file,
    bytes: fsys.statSync(outFile).size,
    at: new Date().toISOString(),
  }, fsys);
  return {ok: true, file: outFile, rel: `audio/${outName}`, from: hit.file, bytes: fsys.statSync(outFile).size};
}

export function providerStatus({cfg = {}} = {}) {
  const s = cfg.studioSfx || {};
  return [
    {name: 'openverse', ready: s.enabled !== false, note: '不用 key，默认可用'},
    {name: 'freesound', ready: !!(s.freesoundToken || process.env.FREESOUND_TOKEN), note: '要免费 token'},
    {name: 'pixabay', ready: false, note: '官方 API 没有音效接口（只有图片/视频），已放弃'},
    {name: 'library', ready: true, note: (s.libraryDir || 'assets/sfx')},
  ];
}
