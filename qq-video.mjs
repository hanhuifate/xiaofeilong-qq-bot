

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAX_BYTES = 300 * 1024 * 1024;


export const MAX_VIDEO_FILES = 24;


export const DEFAULT_TRANSCRIBE_SECONDS = 600;

export function videoSegments(event) {
  return (Array.isArray(event?.message) ? event.message : []).filter(s => s.type === 'video');
}

export function quotedVideo(event) {
  const quote = event?.message?.find?.(s => s.type === 'reply');
  const data = quote?.data || {};
  return data.id ? { id: String(data.id), user: String(data.qq || '') } : null;
}

function isHttp(value) {
  return /^https?:\/\//i.test(String(value || ''));
}


async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`VIDEO_DOWNLOAD_HTTP_${res.status}`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_BYTES) throw new Error('VIDEO_TOO_LARGE');
  if (!res.body) throw new Error('VIDEO_EMPTY');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let size = 0;
  const counted = async function* count(source) {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > MAX_BYTES) throw new Error('VIDEO_TOO_LARGE');
      yield Buffer.from(chunk);
    }
  };

  const source = typeof res.body?.getReader === 'function' ? Readable.fromWeb(res.body) : res.body;
  try {
    await pipeline(Readable.from(counted(source)), fs.createWriteStream(dest));
  } catch (err) {
    try { fs.rmSync(dest, { force: true }); } catch {               }
    throw err;
  }
  if (!size) {
    try { fs.rmSync(dest, { force: true }); } catch {           }
    throw new Error('VIDEO_EMPTY');
  }
  return { file: dest, bytes: size };
}


function pruneVideos(dir, maxFiles = MAX_VIDEO_FILES) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  const entries = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile()) entries.push({ file, at: stat.mtimeMs });
    } catch {              }
  }
  if (entries.length <= maxFiles) return 0;
  entries.sort((a, b) => b.at - a.at);
  let removed = 0;
  for (const old of entries.slice(maxFiles)) {
    try { fs.rmSync(old.file, { force: true }); removed += 1; } catch {              }
  }
  return removed;
}


export async function resolveVideoFile({ segment, api = null, root = '', dir = 'data/qq-video' }) {
  const data = segment?.data || {};
  const raw = String(data.file || data.name || data.path || '');
  const name = (raw.split(/[\\/]/).pop() || 'video.mp4').replace(/[^\w.\-]+/g, '_').slice(-60);

  for (const candidate of [data.file, data.path]) {
    const value = String(candidate || '');
    if (!value || isHttp(value)) continue;
    if (path.isAbsolute(value) && fs.existsSync(value)) return { ok: true, file: value, via: 'path' };
  }

  if (api && raw) {
    try {
      const got = await api.call('get_file', { file_id: raw, download: true });
      const file = String(got?.file || '');
      if (file && !isHttp(file) && path.isAbsolute(file) && fs.existsSync(file)) {
        return { ok: true, file, via: 'get_file' };
      }
      if (got?.base64) {
        const bytes = Buffer.from(String(got.base64), 'base64');
        if (!bytes.length) throw new Error('VIDEO_EMPTY');
        if (bytes.length > MAX_BYTES) throw new Error('VIDEO_TOO_LARGE');
        const dest = path.join(root || process.cwd(), dir, `${Date.now()}-${name}`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, bytes);
        pruneVideos(path.dirname(dest));
        return { ok: true, file: dest, via: 'get_file-base64', bytes: bytes.length };
      }
      if (got?.url && !data.url) data.url = String(got.url);
    } catch (err) {

      if (!data.url) return { ok: false, code: 'VIDEO_FILE_UNAVAILABLE', message: err.message };
    }
  }

  const url = String(data.url || data.file_url || '');
  if (!isHttp(url)) return { ok: false, code: 'VIDEO_NO_SOURCE', message: '这条视频没有可用的地址' };
  const stamp = createHash('sha1').update(url).digest('hex').slice(0, 12);
  const dest = path.join(root || process.cwd(), dir, `${stamp}-${name}`);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return { ok: true, file: dest, via: 'cache' };
  try {
    const saved = await download(url, dest);
    pruneVideos(path.dirname(dest));
    return { ok: true, ...saved, via: 'url' };
  } catch (err) {
    return { ok: false, code: 'VIDEO_DOWNLOAD_FAILED', message: err.message };
  }
}


export async function intakeFrames({ bot = null, paths = [], frames = [], title = '',
  tags = [], reason = '', mark = '视频帧', libraryRoot = '', bvid = '' } = {}) {
  if (!Array.isArray(paths) || !paths.length) return { ok: false, code: 'FRAME_INTAKE_NO_FRAMES' };
  const { adoptFrames } = await import('./frame-intake.mjs');
  const libRoot = libraryRoot || (await import('./asset-library.mjs')).DEFAULT_LIBRARY_ROOT;
  return adoptFrames({
    root: bot?.root || '',
    libraryRoot: libRoot,
    bvid: String(bvid || ''),
    title: String(title || '').slice(0, 120),
    paths,
    frames: (Array.isArray(frames) ? frames : []).map(f => ({ at: Number(f?.at) || 0 })),
    tags: Array.isArray(tags) ? tags : [],
    reason: String(reason || '').slice(0, 120),
    mark
  });
}


export async function transcribeVideo({ bot = null, file = '', language = 'zh', maxSeconds = 0 } = {}) {
  const audio = bot?.biliAudio;
  if (!audio?.transcribeFile) return { ok: false, code: 'AUDIO_UNAVAILABLE',
    note: '本地没有音频服务，只能说"有声音但没转写"。' };
  const cap = Number(maxSeconds) > 0 ? Number(maxSeconds) : DEFAULT_TRANSCRIBE_SECONDS;
  const tr = await audio.transcribeFile({ file, language: String(language || 'zh'), maxSeconds: cap });
  return { ...tr, seconds: tr.seconds || 0, truncated: !!tr.truncated };
}


export async function framesFromVideo({ event, bot, api = null, chat = '', owner = '', messageId = '',
  limit = 0, reason = '', title = '', tags = [], mark = '视频帧', libraryRoot = '',
  library = true, transcribe = true, language = 'zh', maxAudioSeconds = 0 }) {
  const segment = videoSegments(event)[0];
  if (!segment) return { ok: false, code: 'NO_VIDEO' };
  if (!bot?.biliFrames?.grabLocal) return { ok: false, code: 'FRAMES_UNAVAILABLE' };

  const resolved = await resolveVideoFile({ segment, api, root: bot.root || '' });
  if (!resolved.ok) return resolved;

  let grabbed;
  try {
    grabbed = await bot.biliFrames.grabLocal({
      file: resolved.file,
      count: Number(limit) || 0,
      title: String(segment.data?.file || 'QQ 视频'),
      dedupe: true
    });
  } catch (err) {


    let audio = null;
    if (transcribe) {
      try {
        audio = await transcribeVideo({ bot, file: resolved.file, language, maxSeconds: maxAudioSeconds });
      } catch (error) {
        audio = { ok: false, code: 'ASR_FAILED', detail: String(error?.message || error).slice(0, 160) };
      }
    }
    return { ok: false, code: err.message || 'VIDEO_FRAME_FAILED', message: err.message,
      file: resolved.file, via: resolved.via, audio };
  }

  const frames = [];
  const frameIds = [];
  for (let i = 0; i < (grabbed.paths || []).length; i += 1) {
    const file = grabbed.paths[i];
    const at = grabbed.frames?.[i]?.at ?? null;
    let imageId = '';
    try {
      if (bot.media?.addBytes && chat) {
        const entry = await bot.media.addBytes(chat, fs.readFileSync(file), {
          saved: true,
          owner: String(owner || ''),
          label: `QQ 视频第${at ?? '?'}秒`,
          messageId: String(messageId || '')
        });
        imageId = entry?.id || '';
        if (imageId) frameIds.push(imageId);
      }
    } catch {

    }
    frames.push({ at, file, imageId });
  }


  let sheets = [];
  if (frames.length > 1 && bot.biliFrames?.sheet) {
    try {
      const built = await bot.biliFrames.sheet({
        paths: frames.map(f => f.file),
        times: frames.map(f => f.at)
      });
      if (built?.ok && bot.media?.addBytes && chat) {
        const entry = await bot.media.addBytes(chat, fs.readFileSync(built.path), {
          saved: true,
          owner: String(owner || ''),
          label: `视频全景（${built.cols}×${built.rows}，每格左上角是秒数）`,
          messageId: String(messageId || '')
        });
        if (entry?.id) sheets.push({ ...built, imageId: entry.id });
        else sheets.push(built);
      } else if (built?.ok) {
        sheets.push(built);
      }
    } catch {

    }
  }

  const imageIds = [...sheets.map(s => s.imageId).filter(Boolean), ...frameIds];


  let intake = null;
  if (library && frames.length) {
    try {
      intake = await intakeFrames({ bot, paths: grabbed.paths || [], frames: grabbed.frames || [],
        title, tags, reason: reason || '主人发来的视频', mark, libraryRoot });
    } catch (error) {
      intake = { ok: false, code: 'FRAME_INTAKE_FAILED', message: String(error?.message || error).slice(0, 160) };
    }
  }


  let audio = null;
  if (transcribe) {
    try {
      audio = await transcribeVideo({ bot, file: resolved.file, language, maxSeconds: maxAudioSeconds });
    } catch (error) {
      audio = { ok: false, code: 'ASR_FAILED', detail: String(error?.message || error).slice(0, 160) };
    }
  }

  return {
    ok: frames.length > 0,
    code: frames.length ? 'VIDEO_FRAMES' : 'VIDEO_FRAME_FAILED',
    source: 'qq-video',
    file: resolved.file,
    via: resolved.via,
    duration: grabbed.duration || 0,
    frames,
    paths: grabbed.paths || [],
    dropped: grabbed.dropped || [],
    sheets,
    imageIds,
    library: intake,
    audio,
    reason
  };
}


export async function attachFrames({ bot, chat, owner = '', messageId = '', paths = [], times = [], label = '视频静帧' } = {}) {
  const files = (Array.isArray(paths) ? paths : []).filter(file => typeof file === 'string' && file);
  const imageIds = [];
  const sheets = [];
  if (!files.length || !bot?.media?.addBytes) return { imageIds, sheets };
  if (files.length > 1 && bot.biliFrames?.sheet) {
    try {
      const built = await bot.biliFrames.sheet({ paths: files, times: Array.isArray(times) ? times : [] });
      if (built?.ok) {
        const saved = await bot.media.addBytes(chat, fs.readFileSync(built.path), {
          saved: true, owner, messageId,
          label: `视频全景（${built.cols}×${built.rows}，每格左上角是秒数）`
        });
        sheets.push({ ...built, imageId: saved.id });
        imageIds.push(saved.id);
      }
    } catch {                  }
  }
  for (const file of files) {
    try {
      const saved = await bot.media.addBytes(chat, fs.readFileSync(file), { saved: true, owner, messageId, label });
      imageIds.push(saved.id);
    } catch {                         }
  }
  return { imageIds, sheets };
}

export function videoNotes({ looked = null } = {}) {
  const lines = [];
  if (!looked) return lines;
  if (!looked.ok) {
    lines.push(`[这条视频没抽成画面：${looked.code || '原因未知'}]`);
  } else {
    const bits = [
      looked.duration ? `时长约 ${Math.round(looked.duration)} 秒` : '',
      `抽了 ${looked.frames?.length || 0} 帧`,
      looked.dropped?.length ? `去掉 ${looked.dropped.length} 张跟前一张几乎一样的` : '',
      looked.imageIds?.length ? '画面已经放进图库，你看得到' : '',
      looked.library?.ok
        ? `其中 ${looked.library.addedCount} 帧收进了素材库、打了「视频帧」标记`
        : (looked.library?.code ? `素材库没存上（${looked.library.code}）` : '')
    ].filter(Boolean).join('，');
    lines.push(`[宿主已经从这条视频里抽帧看过画面：${bits}。只说画面里真有的东西。]`);
  }

  if (looked.sheets?.length) {
    const first = looked.sheets[0];
    lines.push(`[${looked.sheets.length} 张全景图是按时间顺序拼的（${first.cols} 列 × ${first.rows} 行，`
      + '从左到右、从上到下，每格左上角是秒数），你看到的就是这些关键画面；'
      + '想要某一秒的原图，去素材库按「视频帧」找。]');
  }
  const heard = looked.audio || null;
  if (heard?.ok) {
    const text = String(heard.text || '').replace(/\s+/g, ' ').trim();
    const cut = text.length > 1500 ? `${text.slice(0, 1500)}…（太长，后面没全给）` : text;
    lines.push(`[宿主已经把这条视频的声音转成文字（${Math.round(heard.seconds || 0)} 秒`
      + `${heard.truncated ? '，只转了前面一段' : ''}，机器转写可能有错字）：`
      + `${cut || '（几乎是空的，大概是纯音乐或没人说话）'}]`);
  } else if (heard?.code === 'AUDIO_NO_TRACK') {
    lines.push('[这条视频没有音轨，听不到声音。]');
  } else if (heard) {
    lines.push(`[这条视频的声音没转成：${heard.code || '原因未知'}。别编台词、配乐或语气。]`);
  }
  return lines;
}
