


import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { bundledFfmpeg, pathFfmpeg, probeFfmpeg } from './ffmpeg.mjs';
import { contactSheet } from './frame-sheet.mjs';


const run = (file, args, opts = {}) => promisify(execFile)(file, args, {windowsHide: true, ...opts});

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';


export const MAX_FRAMES = 12;


export function framesForDuration(duration = 0) {
  const seconds = Number(duration) || 0;
  if (!seconds) return 4;
  if (seconds <= 300) return 4;
  if (seconds <= 900) return 6;
  if (seconds <= 1800) return 8;
  if (seconds <= 3600) return 10;
  return MAX_FRAMES;
}

                                                                              export function frameTimes({ duration = 0, at = [], count = 3 } = {}) {
  const limit = Math.max(1, Number(count) || 3);
  const asked = (Array.isArray(at) ? at : String(at || '').split(/[,，\s]+/))
    .map(value => Number(value))
    .filter(value => Number.isFinite(value) && value > 0)
    .map(value => Math.round(duration ? Math.min(value, Math.max(1, duration - 1)) : value));
  if (asked.length) {


    return [...new Set(asked)].sort((a, b) => a - b).slice(0, limit);
  }
  if (!duration) return [];
  const points = [];
  for (let i = 0; i < limit; i++) points.push(Math.round(duration * (i + 0.5) / limit));
  return [...new Set(points)];
}


export function pickTrack(videos = []) {
  const list = (videos || []).filter(v => v && v.url);
  if (!list.length) return null;
  const avc = list.filter(v => /avc1|h264/i.test(v.codecs));
  const pool = avc.length ? avc : list;
  const near720 = pool.filter(v => v.id === 64 || v.height === 720);
  const chosen = (near720.length ? near720 : pool).sort((a, b) => a.bandwidth - b.bandwidth)[0];
  return chosen || null;
}


async function mapLimit(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await worker(items[index], index);
    }
  }));
  return out;
}


export const HASH_WIDTH = 16;
export const HASH_HEIGHT = 16;
export const HASH_BITS = HASH_WIDTH * HASH_HEIGHT;

export async function dHash({ binary, file, exec = run, timeoutMs = 20000, width = HASH_WIDTH, height = HASH_HEIGHT }) {
  const cols = Math.max(2, Math.min(32, Number(width) || HASH_WIDTH));
  const rows = Math.max(2, Math.min(32, Number(height) || HASH_HEIGHT));
  const { stdout } = await exec(binary, ['-hide_banner', '-loglevel', 'error', '-i', file,
    '-vf', `scale=${cols + 1}:${rows}:flags=area,format=gray`, '-f', 'rawvideo', '-'],
  { encoding: 'buffer', timeout: timeoutMs, maxBuffer: 1 << 20, windowsHide: true });
  const pixels = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
  const stride = cols + 1;
  if (pixels.length < stride * rows) return null;
  let bits = 0n;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (pixels[y * stride + x] > pixels[y * stride + x + 1]) bits |= 1n << BigInt(y * cols + x);
    }
  }
  return bits;
}

export function hamming(a, b) {
  let value = a ^ b;
  let count = 0;
  while (value) { value &= value - 1n; count++; }
  return count;
}


export function dedupeByHash(frames = [], { threshold = 12, minKept = 0 } = {}) {
  const has = frame => frame && frame.hash !== null && frame.hash !== undefined;
  const keptIdx = [];
  const droppedAt = new Map();
  frames.forEach((frame, index) => {
    if (!has(frame)) { keptIdx.push(index); return; }
    const twin = keptIdx.find(other => hamming(frames[other].hash, frame.hash) <= threshold);
    if (twin === undefined) keptIdx.push(index);
    else droppedAt.set(index, frames[twin].at);
  });


  const floor = Math.max(0, Math.min(frames.length, Number(minKept) || 0));
  if (keptIdx.length < floor) {

    const candidates = [...droppedAt.keys()].sort((a, b) => a - b);
    const need = floor - keptIdx.length;
    for (let k = 0; k < need && candidates.length; k++) {


      const pick = need === 1
        ? candidates[candidates.length - 1]
        : candidates[Math.round((k * (candidates.length - 1)) / (need - 1))];
      if (droppedAt.delete(pick)) keptIdx.push(pick);
    }
    keptIdx.sort((a, b) => a - b);
  }
  return {
    kept: keptIdx.map(index => frames[index]),
    dropped: [...droppedAt.entries()].map(([index, sameAs]) => ({ ...frames[index], sameAs }))
  };
}

export class BiliFrames {
  constructor({ client, root = '', ffmpeg = '', timeoutMs = 45000, maxFrames = MAX_FRAMES, maxFiles = 240, now = Date.now, exec = null } = {}) {
    this.client = client;
    this.root = root;
    this.ffmpeg = String(ffmpeg || process.env.DFL_FFMPEG || '');
    this.timeoutMs = Math.max(5000, Number(timeoutMs) || 45000);
    this.maxFrames = Math.max(1, Math.min(MAX_FRAMES, Number(maxFrames) || MAX_FRAMES));
    this.maxFiles = Math.max(8, Number(maxFiles) || 240);
    this.now = now;
    this.exec = exec || run;
    this.ready = '';
  }

  #dir() {
    return this.root ? path.join(this.root, 'data/bili-frames') : '';
  }


  #localDir() {
    return this.root ? path.join(this.root, 'data/video-frames') : '';
  }


  async #binary() {
    if (this.ready) return this.ready;
    const dir = this.#dir();
    if (!dir) throw Error('FRAMES_NO_ROOT');
    this.ready = await probeFfmpeg({ exec: this.exec, probeFile: path.join(dir, 'probe.jpg'),
      candidates: [this.ffmpeg, ...pathFfmpeg(), ...bundledFfmpeg()] });
    return this.ready;
  }

  #trim(dir) {
    try {
      const files = fs.readdirSync(dir)
        .filter(name => name.endsWith('.jpg'))
        .map(name => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const file of files.slice(this.maxFiles)) fs.rmSync(path.join(dir, file.name), { force: true });
    } catch {                                               }
  }


  async durationOf(file) {
    const binary = await this.#binary();
    let text = '';
    try {
      const out = await this.exec(binary, ['-hide_banner', '-i', file], { timeout: this.timeoutMs, maxBuffer: 1 << 20 });
      text = String(out.stderr || out.stdout || '');
    } catch (error) {


      text = String(error?.stderr || error?.stdout || '');
    }
    const match = /Duration:\s*(\d+):(\d+):(\d+)(?:\.(\d+))?/.exec(text);
    if (!match) return 0;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }


  async grab({ bvid, cid = 0, at = [], count = 0, title = '', duration = 0, dedupe = false } = {}) {
    const id = String(bvid || '').trim();
    if (!/^BV[0-9A-Za-z]{10}$/.test(id)) throw Error('BILI_BVID_INVALID');
    const dir = this.#dir();
    if (!dir) throw Error('FRAMES_NO_ROOT');
    fs.mkdirSync(dir, { recursive: true });
    const binary = await this.#binary();


    const client = typeof this.client === 'function' ? this.client() : this.client;
    let videoCid = Number(cid) || 0;
    let seconds = Number(duration) || 0;
    let name = String(title || '');
    if (!videoCid || !seconds) {
      const info = await client.video({ bvid: id });
      videoCid = videoCid || Number(info?.pages?.[0]?.cid) || Number(info?.cid) || 0;
      seconds = seconds || Number(info?.duration) || 0;
      name = name || String(info?.title || '');
    }
    if (!videoCid) throw Error('BILI_CID_MISSING');

    const play = await client.playurl({ bvid: id, cid: videoCid });
    const track = pickTrack(play.videos);
    if (!track) throw Error('BILI_NO_VIDEO_TRACK');
    if (!seconds && play.dur) seconds = play.dur;

    const want = Math.min(this.maxFrames, Math.max(1, Number(count) || framesForDuration(seconds)));
    const times = frameTimes({ duration: seconds, at, count: want });
    if (!times.length) throw Error('FRAMES_NO_TIMESTAMP');

    const headers = `Referer: https://www.bilibili.com/\r\nUser-Agent: ${UA}\r\n` +
      (client?.cookie ? `Cookie: ${client.cookie}\r\n` : '');


    const urls = (Array.isArray(track.urls) && track.urls.length ? track.urls : [track.url]).filter(Boolean);
    let streamUrl = urls[0];
    let lastFailure = null;
    const pull = async (second, file) => {
      const order = [streamUrl, ...urls.filter(url => url !== streamUrl)];
      for (const url of order) {
        try {
          await this.exec(binary, ['-hide_banner', '-loglevel', 'error',
            '-headers', headers,
            '-ss', String(second), '-i', url,
            '-frames:v', '1', '-q:v', '3', '-y', file], { timeout: this.timeoutMs, maxBuffer: 1 << 22 });
          if (fs.existsSync(file) && fs.statSync(file).size) {
            streamUrl = url;
            return true;
          }
          lastFailure = Error('FRAMES_EMPTY_OUTPUT');
        } catch (error) {
          lastFailure = error;
        }
        try { fs.rmSync(file, { force: true }); } catch {                       }
      }
      return false;
    };
    const grabbed = await mapLimit(times, 3, async second => {
      const file = path.join(dir, `${id}-${second}.jpg`);


      if (fs.existsSync(file) && fs.statSync(file).size) {
        return { at: second, path: file, kb: Math.round(fs.statSync(file).size / 1024), cached: true };
      }
      if (!(await pull(second, file))) return null;
      return { at: second, path: file, kb: Math.round(fs.statSync(file).size / 1024) };
    });
    const frames = grabbed.filter(Boolean);
    if (!frames.length) throw Error('FRAMES_EXTRACT_FAILED' + (lastFailure ? ': ' + String(lastFailure.message || lastFailure).slice(0, 200) : ''));
    this.#trim(dir);

    const result = {
      bvid: id, title: name, duration: Math.round(seconds),
      quality: play.quality, track: { id: track.id, height: track.height, codec: track.codecs },
      frames: frames.map(({ at, kb }) => ({ at, kb })),
      paths: frames.map(frame => frame.path)
    };
    if (!dedupe) return result;
    return { ...result, ...(await this.#dedupeFrames(frames, binary)) };
  }

  async #dedupeFrames(frames, binary) {
    const hashed = await mapLimit(frames, 3, async frame => {
      const hash = await dHash({ binary, file: frame.path, exec: this.exec }).catch(() => null);
      return { ...frame, hash };
    });
    const { kept, dropped } = dedupeByHash(hashed, { minKept: Math.ceil(hashed.length / 2) });
    return {
      frames: kept.map(({ at, kb }) => ({ at, kb })),
      paths: kept.map(frame => frame.path),
      dropped: dropped.map(({ at, sameAs }) => ({ at, sameAs })),
      hashes: Object.fromEntries(hashed.filter(f => f.hash !== null && f.hash !== undefined).map(f => [f.at, f.hash.toString(16)]))
    };
  }


  async grabLocal({ file, at = [], count = 0, title = '', duration = 0, dedupe = true, prefix = '' } = {}) {
    const source = String(file || '');
    if (!source || !fs.existsSync(source)) throw Error('LOCAL_VIDEO_MISSING');
    const dir = this.#localDir();
    if (!dir) throw Error('FRAMES_NO_ROOT');
    fs.mkdirSync(dir, { recursive: true });
    const binary = await this.#binary();

    const seconds = Number(duration) || await this.durationOf(source);
    if (!seconds) throw Error('LOCAL_VIDEO_NO_DURATION');
    const stem = String(prefix || path.basename(source, path.extname(source))).replace(/[^\w-]+/g, '').slice(0, 40) || 'video';
    const want = Math.min(this.maxFrames, Math.max(1, Number(count) || framesForDuration(seconds)));
    const times = frameTimes({ duration: seconds, at, count: want });
    if (!times.length) throw Error('FRAMES_NO_TIMESTAMP');

    const grabbed = await mapLimit(times, 3, async second => {
      const out = path.join(dir, `${stem}-${second}.jpg`);
      await this.exec(binary, ['-hide_banner', '-loglevel', 'error',
        '-ss', String(second), '-i', source, '-frames:v', '1', '-q:v', '3', '-y', out],
      { timeout: this.timeoutMs, maxBuffer: 1 << 22 });
      if (!fs.existsSync(out) || !fs.statSync(out).size) return null;
      return { at: second, path: out, kb: Math.round(fs.statSync(out).size / 1024) };
    });
    const frames = grabbed.filter(Boolean);
    if (!frames.length) throw Error('FRAMES_EXTRACT_FAILED');
    this.#trim(dir);

    const deduped = await this.#dedupeFrames(frames, binary);
    return {
      source: 'local', title: String(title || stem), duration: Math.round(seconds),
      frames: dedupe === false ? frames.map(({ at, kb }) => ({ at, kb })) : deduped.frames,
      paths: dedupe === false ? frames.map(f => f.path) : deduped.paths,
      dropped: deduped.dropped, hashes: deduped.hashes
    };
  }


  async sheet({ paths = [], times = [], out = '', cols = 0, font = '', timeoutMs = 30000 } = {}) {
    const dir = this.#localDir();
    if (!dir) throw Error('FRAMES_NO_ROOT');
    const binary = await this.#binary();
    return contactSheet({
      exec: this.exec, binary, paths, times, cols, font, timeoutMs,
      out: String(out || '') || path.join(dir, `sheet-${this.now()}.jpg`)
    });
  }
}
