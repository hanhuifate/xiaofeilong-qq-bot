


import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {spawn as defaultSpawn} from 'node:child_process';

import {installSfxFile} from './studio-sfx-online.mjs';


export const SKILL_PREFIX = {fs: 'freesound', px: 'pixabay', mk: 'mixkit', kn: 'kenney'};
export const SKILL_PROVIDERS = Object.values(SKILL_PREFIX);

export function skillScriptCandidates({cfg = {}, root = process.cwd(), env = process.env} = {}) {
  const s = cfg.studioSfx || {};
  return [
    s.skillScript,
    env.SFX_SKILL,
    path.join(root, 'studio-motion-skills', 'sound', 'sfx-sources', 'scripts', 'sfx.py'),
    "./runtime/optional/DafeilongVoice/tools/sound/sfx-sources/scripts/sfx.py",
  ].filter(Boolean).map(String);
}

export function findSkillScript({cfg = {}, root = process.cwd(), env = process.env, exists = defaultExists} = {}) {
  return skillScriptCandidates({cfg, root, env}).find(p => exists(p)) || '';
}

export function skillPython({cfg = {}} = {}) {
  return String((cfg.studioSfx || {}).skillPython || 'python');
}

export function skillStatus({cfg = {}, root = process.cwd(), env = process.env, exists = defaultExists} = {}) {
  const script = findSkillScript({cfg, root, env, exists});
  const python = skillPython({cfg});
  return {
    ready: !!script,
    script,
    python,
    note: script
      ? `音效 skill 已就位（${python} + ${path.basename(script)}）：Freesound 免 token、Mixkit/Kenney 免 key；Pixabay 过了 Cloudflare 才行`
      : '音效 skill 没装（clone https://github.com/sxhzju/sound 到本机，再把 studioSfx.skillScript 指到 sfx-sources/scripts/sfx.py）',
  };
}

export function skillIndexPath({home = os.homedir()} = {}) {
  return path.join(home, '.cache', 'sfx-sources', 'index.json');
}


export function skillCachePath({home = os.homedir()} = {}) {
  return path.join(home, '.cache', 'sfx-sources');
}

export function kenneyPackDir({pack, home = os.homedir()} = {}) {
  return path.join(skillCachePath({home}), 'kenney', String(pack));
}


export function listKenneyFiles({pack, home = os.homedir(), fsys = fs, limit = 40} = {}) {
  const dir = kenneyPackDir({pack, home});
  const out = [];
  const walk = d => {
    let names = [];
    try { names = fsys.readdirSync(d, {withFileTypes: true}); } catch { return; }
    for (const e of names) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.(wav|ogg|mp3)$/i.test(e.name)) out.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  };
  walk(dir);
  out.sort();
  return typeof limit === 'number' ? out.slice(0, limit) : out;
}

export function readSkillIndex({indexFile = skillIndexPath(), fsys = fs} = {}) {
  try {
    const raw = fsys.readFileSync(indexFile, 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}


export function durSeconds(text) {
  const t = String(text || '').trim();
  if (!t) return 0;
  const colon = /^(\d+):(\d+(?:\.\d+)?)$/.exec(t);
  if (colon) return Number(colon[1]) * 60 + Number(colon[2]);
  const s = /^(\d+(?:\.\d+)?)\s*s?$/i.exec(t);
  return s ? Number(s[1]) : 0;
}


export function rowToResult(key, row, {provider} = {}) {
  const seconds = durSeconds(row?.dur);
  return {
    id: key,
    route: 'skill',
    provider: provider || SKILL_PREFIX[String(key).split(':')[0]] || 'skill',
    origin: SKILL_PREFIX[String(key).split(':')[0]] || '',
    title: row?.title || '',
    creator: row?.author || '',
    license: row?.license || '',
    seconds,
    url: row?.url || row?.preview || '',
    preview: row?.preview || '',
    page: row?.page || '',
    heat: Number(row?.downloads || row?.likes || 0),
    stats: row?.stats || '',
    desc: row?.desc || '',
  };
}


export function rankSkillRows(rows, {maxSeconds = 8, targetSeconds = 1.2, limit} = {}) {
  const scored = rows
    .filter(r => r && (r.url || r.preview))
    .map(r => {


      const seconds = r.dur ? durSeconds(r.dur) : Number(r.seconds || 0);
      if (seconds && seconds > maxSeconds) return null;
      const durFit = seconds ? 1 - Math.min(1, Math.abs(seconds - targetSeconds) / Math.max(targetSeconds, 0.5)) : 0.5;
      const heat = Math.log10(1 + Number(r.heat || 0));
      return {...r, seconds, score: durFit * 2 + heat};
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  return typeof limit === 'number' ? scored.slice(0, limit) : scored;
}

function defaultExists(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function runScript({python, script, args, run = defaultSpawn, timeoutMs = 180000}) {
  return new Promise(resolve => {
    let child;
    try {
      child = run(python, [script, ...args], {windowsHide: true});
    } catch (err) {
      resolve({ok: false, code: 'SFX_SKILL_SPAWN_FAILED', detail: String(err?.message || err)});
      return;
    }
    let out = '';
    let err = '';
    let done = false;
    const finish = res => { if (!done) { done = true; clearTimeout(timer); resolve(res); } };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {            }
      finish({ok: false, code: 'SFX_SKILL_TIMEOUT', detail: `${timeoutMs}ms`});
    }, timeoutMs);
    child.stdout?.on('data', d => { out += String(d); });
    child.stderr?.on('data', d => { err += String(d); });
    child.on('error', e => finish({ok: false, code: 'SFX_SKILL_SPAWN_FAILED', detail: String(e?.message || e)}));
    child.on('close', code => finish({ok: code === 0, code: code === 0 ? '' : `SFX_SKILL_EXIT_${code}`, stdout: out, stderr: err}));
  });
}


export function skillArgs({provider, query, limit = 8, license = 'cc0', pages, page} = {}) {
  if (provider === 'kenney') return query ? ['kenney', String(query)] : ['kenney'];
  const args = [provider, String(query || ''), '-n', String(Math.max(1, Math.min(20, Number(limit) || 8))), '--urls'];
  if (provider === 'freesound' && license) args.push('--license', String(license));
  if (pages && (provider === 'freesound' || provider === 'pixabay')) args.push('--pages', String(pages));
  if (page && (provider === 'freesound' || provider === 'pixabay')) args.push('-p', String(page));
  return args;
}


export function parseKenneyPacks(stdout) {
  return String(stdout || '')
    .split(/\s+/)
    .map(s => s.trim())
    .filter(s => /^[a-z0-9][a-z0-9-]{2,}$/i.test(s))
    .filter(s => !/^(key|kn:|usage|error)/i.test(s));
}


export function kenneyDownloadId(pack) {
  return Buffer.from(`assets/${String(pack || '').trim()}`, 'utf8').toString('hex');
}

export function kenneyDownloadLinkUrl(pack) {
  return `https://kenney.nl/download-link/${kenneyDownloadId(pack)}`;
}


export async function resolveKenneyZip({pack, fetchImpl = globalThis.fetch, timeoutMs = 60000} = {}) {
  if (typeof fetchImpl !== 'function') return {ok: false, code: 'SFX_SKILL_NO_FETCH', detail: '环境里没有 fetch'};
  try {
    const res = await fetchImpl(kenneyDownloadLinkUrl(pack), {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        referer: `https://kenney.nl/assets/${pack}`,
      },
      signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!res?.ok) return {ok: false, code: `SFX_SKILL_HTTP_${res?.status ?? 0}`, detail: kenneyDownloadLinkUrl(pack)};
    const body = await res.json();
    const url = String(body?.url || '');
    if (!url) return {ok: false, code: 'SFX_SKILL_NO_ZIP_URL', detail: JSON.stringify(body).slice(0, 200)};
    return {ok: true, url};
  } catch (err) {
    return {ok: false, code: 'SFX_SKILL_NETWORK', detail: String(err?.message || err).slice(0, 200)};
  }
}


export function unzipBufferTo({buffer, dir, fsys = fs} = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const eocd = (() => {
    const min = Math.max(0, buf.length - 66000);
    for (let i = buf.length - 22; i >= min; i--) if (buf.readUInt32LE(i) === 0x06054b50) return i;
    return -1;
  })();
  if (eocd < 0) return {ok: false, code: 'SFX_SKILL_NOT_A_ZIP'};
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const written = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (!name || /(^\/|^[a-zA-Z]:|(^|\/)\.\.(\/|$))/.test(name)) continue;
    if (/\/$/.test(name)) continue;
    const lnl = buf.readUInt16LE(localOff + 26);
    const lel = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lnl + lel;
    const raw = buf.slice(start, start + compSize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) { try { data = zlib.inflateRawSync(raw); } catch { continue; } }
    else continue;
    const target = path.join(dir, name);
    fsys.mkdirSync(path.dirname(target), {recursive: true});
    fsys.writeFileSync(target, data);
    written.push(name);
  }
  return written.length ? {ok: true, files: written} : {ok: false, code: 'SFX_SKILL_NOT_A_ZIP'};
}


export async function fetchKenneyPack({pack, home = os.homedir(), fetchImpl = globalThis.fetch,
  fsys = fs, timeoutMs = 300000} = {}) {
  const dir = kenneyPackDir({pack, home});
  if (fsys.existsSync(dir) && listKenneyFiles({pack, home, fsys, limit: 1}).length) return {ok: true, dir, cached: true};
  const link = await resolveKenneyZip({pack, fetchImpl, timeoutMs: Math.min(timeoutMs, 60000)});
  if (!link.ok) return link;
  try {
    const res = await fetchImpl(link.url, {headers: {'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'},
      signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined});
    if (!res?.ok) return {ok: false, code: `SFX_SKILL_HTTP_${res?.status ?? 0}`, detail: link.url};
    const buf = Buffer.from(await res.arrayBuffer());
    const un = unzipBufferTo({buffer: buf, dir, fsys});
    if (!un.ok) return {...un, detail: `下了 ${buf.length} B 但解不开`};
    return {ok: true, dir, cached: false, bytes: buf.length, files: un.files.length};
  } catch (err) {
    return {ok: false, code: 'SFX_SKILL_NETWORK', detail: String(err?.message || err).slice(0, 200)};
  }
}


export async function ensureKenneyPack({pack, script, python = 'python', run = defaultSpawn, fsys = fs,
  home = os.homedir(), timeoutMs = 300000, fetchImpl = globalThis.fetch} = {}) {
  if (!pack) return {ok: false, code: 'SFX_SKILL_NO_PACK'};
  const dir = kenneyPackDir({pack, home});
  if (fsys.existsSync(dir)) return {ok: true, dir, cached: true};
  const got = script && fsys.existsSync(script)
    ? await runScript({python, script, args: ['kenney', String(pack)], run, timeoutMs})
    : {ok: false, code: 'SFX_SKILL_NOT_INSTALLED'};
  if (fsys.existsSync(dir)) return {ok: true, dir, cached: false};

  const mine = await fetchKenneyPack({pack, home, fetchImpl, fsys, timeoutMs});
  if (mine.ok) return {...mine, skillFailed: `${got.code || ''} ${String(got.stderr || got.stdout || got.detail || '').trim()}`.trim().slice(0, 200)};
  return {ok: false, code: 'SFX_SKILL_PACK_FAILED',
    detail: `${got.code || ''} ${String(got.stderr || got.stdout || got.detail || '').trim()}｜自己取也失败：${mine.code || ''} ${mine.detail || ''}`.trim().slice(0, 300)};
}


export async function searchViaSkill({provider = 'freesound', query, limit = 8, license = 'cc0', pages, page, maxSeconds = 8,
  script, python = 'python', run = defaultSpawn, timeoutMs = 180000, indexFile = skillIndexPath(), fsys = fs,
  home = os.homedir(), cacheDir, fetchImpl = globalThis.fetch} = {}) {
  const q = String(query || '').trim();
  if (!q && provider !== 'kenney') return {ok: false, code: 'SFX_QUERY_EMPTY'};
  if (!script || !fsys.existsSync(script)) return {ok: false, code: 'SFX_SKILL_NOT_INSTALLED', detail: 'skillScript 没配或不存在'};
  const prefix = Object.keys(SKILL_PREFIX).find(k => SKILL_PREFIX[k] === provider);
  if (!prefix) return {ok: false, code: 'SFX_SKILL_UNKNOWN_PROVIDER', detail: provider};
  const dir = cacheDir || skillCachePath({home});

  if (provider === 'kenney') {
    const pack = q;
    if (pack) {
      const ready = await ensureKenneyPack({pack, script, python, run, fsys, home, timeoutMs, fetchImpl});
      if (!ready.ok) return {ok: false, code: ready.code, detail: ready.detail};
      const files = listKenneyFiles({pack, home, fsys, limit: 60});
      if (!files.length) return {ok: false, code: 'SFX_SKILL_NO_RESULTS', detail: `包里没找到音频文件：${pack}`};
      const rows = files.map(f => ({id: `kn:${pack}/${f}`, route: 'skill', provider: 'kenney', origin: 'kenney',
        title: f, creator: 'Kenney', license: 'CC0', seconds: 0, url: `kenney-cache:${pack}/${f}`,
        heat: 0, desc: `Kenney 包 ${pack}`}));
      return {ok: true, rows, provider, query: q};
    }
    const got = await runScript({python, script, args: ['kenney'], run, timeoutMs});
    if (!got.ok) return {ok: false, code: got.code || 'SFX_SKILL_FAILED', detail: String(got.stderr || got.detail || '').slice(0, 300)};
    const packs = parseKenneyPacks(got.stdout);
    if (!packs.length) return {ok: false, code: 'SFX_SKILL_NO_RESULTS', detail: '没解析出包名'};
    return {ok: true, provider, query: '',
      rows: packs.slice(0, Number(limit) || 40).map(p => ({id: `kn:${p}`, route: 'skill', provider: 'kenney',
        origin: 'kenney', title: p, creator: 'Kenney', license: 'CC0', seconds: 0,
        url: `kenney-pack:${p}`, heat: 0, desc: 'Kenney 音效包（整包，选一个包再挑文件）'}))};
  }

  const args = skillArgs({provider, query: q, limit, license, pages, page});
  const got = await runScript({python, script, args, run, timeoutMs});
  if (!got.ok) {
    return {ok: false, code: got.code || 'SFX_SKILL_FAILED', detail: String(got.stderr || got.detail || '').slice(0, 300)};
  }

  const index = readSkillIndex({indexFile, fsys});
  const rows = Object.entries(index)
    .filter(([key]) => key.startsWith(`${prefix}:`))

    .map(([key, row]) => rowToResult(row?.key || key, row, {provider}));
  const ranked = rankSkillRows(rows, {maxSeconds, limit});
  if (!ranked.length) return {ok: false, code: 'SFX_SKILL_NO_RESULTS', detail: `${provider} 上没搜到「${q}」`};
  return {ok: true, rows: ranked, provider, query: q, stdout: String(got.stdout || '').slice(0, 2000)};
}


export async function fetchViaSkill({id, script, python = 'python', run = defaultSpawn, timeoutMs = 300000, fsys = fs, dir} = {}) {
  if (!id) return {ok: false, code: 'SFX_SKILL_NO_KEY'};
  if (!script || !fsys.existsSync(script)) return {ok: false, code: 'SFX_SKILL_NOT_INSTALLED'};
  const tmp = dir || fsys.mkdtempSync(path.join(os.tmpdir(), 'sfx-skill-'));
  const before = new Set(safeReadDir(tmp, fsys));
  const got = await runScript({python, script, args: ['get', tmp, String(id)], run, timeoutMs});
  if (!got.ok) return {ok: false, code: got.code || 'SFX_SKILL_GET_FAILED', detail: String(got.stderr || got.detail || '').slice(0, 300), dir: tmp};
  const after = safeReadDir(tmp, fsys).filter(n => !before.has(n) && !n.endsWith('.part'));
  if (!after.length) return {ok: false, code: 'SFX_SKILL_GET_FAILED', detail: '脚本没报错，但目录里没有新文件', dir: tmp};
  return {ok: true, file: path.join(tmp, after[0]), dir: tmp, note: String(got.stdout || '').trim()};
}


export async function downloadViaSkill({result, dir, cfg = {}, script, python = 'python', run = defaultSpawn,
  ffmpeg, fsys = fs, spawnImpl, timeoutMs = 300000, home = os.homedir(), fetchImpl = globalThis.fetch} = {}) {
  const id = String(result?.id || '');
  const isKenney = id.startsWith('kn:');
  const pack = isKenney ? id.slice(3).split('/')[0] : '';

  if (isKenney) {
    const ready = await ensureKenneyPack({pack, script, python, run, fsys, home, timeoutMs, fetchImpl});
    if (!ready.ok) return ready;
  }
  const got = await fetchViaSkill({id, script, python, run, timeoutMs, fsys});
  if (!got.ok) {

    if (isKenney) {
      const files = listKenneyFiles({pack, home, fsys, limit: 20});
      if (files.length) return {...got, available: files, detail: `${got.detail || ''}；包里前几个：${files.slice(0, 8).join('、')}`};
    }
    return got;
  }
  try {
    return await installSfxFile({srcFile: got.file, dir, cfg, ffmpeg, fsys, spawnImpl, result});
  } finally {
    try { fsys.rmSync(got.dir, {recursive: true, force: true}); } catch {                   }
  }
}

function safeReadDir(dir, fsys) {
  try { return fsys.readdirSync(dir); } catch { return []; }
}
