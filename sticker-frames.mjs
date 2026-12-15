import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { bundledFfmpeg, pathFfmpeg, probeFfmpeg } from './ffmpeg.mjs';


const run = (file, args, opts = {}) => promisify(execFile)(file, args, {windowsHide: true, ...opts});
const MAX_KEEP_FILES = 600;


export function readGifInfo(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 14) return null;
  const head = buffer.toString('latin1', 0, 6);
  if (head !== 'GIF87a' && head !== 'GIF89a') return null;
  const width = buffer.readUInt16LE(6), height = buffer.readUInt16LE(8);
  const packed = buffer[10];
  let pos = 13;
  if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1));
  let frames = 0, durationMs = 0, pending = 0;
  while (pos < buffer.length) {
    const marker = buffer[pos++];
    if (marker === 0x3b) break;
    if (marker === 0x2c) {
      if (pos + 9 > buffer.length) break;
      const local = buffer[pos + 8];
      pos += 9;
      if (local & 0x80) pos += 3 * (1 << ((local & 0x07) + 1));
      if (pos >= buffer.length) break;
      pos += 1;
      while (pos < buffer.length) { const size = buffer[pos++]; if (!size) break; pos += size; }
      frames++; durationMs += pending; pending = 0;
    } else if (marker === 0x21) {
      if (pos >= buffer.length) break;
      const label = buffer[pos++];
      if (label === 0xf9) {
        const size = buffer[pos++];
        if (size >= 4 && pos + 4 <= buffer.length) pending = buffer.readUInt16LE(pos + 1) * 10;
        pos += size;
        if (buffer[pos] === 0) pos++;
      } else {
        while (pos < buffer.length) { const size = buffer[pos++]; if (!size) break; pos += size; }
      }
    } else break;
  }
  if (!frames) return null;
  return { width, height, frames, durationMs };
}


export const MIN_FRAMES = 3;
export const MAX_FRAMES = 10;


export function frameCountFor({ frames = 0, min = MIN_FRAMES, max = MAX_FRAMES } = {}) {
  const floor = Math.max(1, Number(min) || MIN_FRAMES);
  const ceiling = Math.max(floor, Number(max) || MAX_FRAMES);
  const total = Math.max(0, Number(frames) || 0);
  if (!total) return floor;
  return Math.max(floor, Math.min(ceiling, Math.round(total / 8)));
}


export function frameIndices({ frames = 0, count = 3 } = {}) {
  const total = Math.max(0, Number(frames) || 0);
  if (!total) return [];
  const want = Math.max(1, Math.min(Number(count) || 3, total));
  if (want >= total) return [...Array(total).keys()];
  const out = [];
  for (let i = 0; i < want; i++) out.push(Math.floor((i + 0.5) * total / want));
  return [...new Set(out)];
}


export class StickerFrames {
  constructor({ root = '', ffmpeg = '', maxFrames = MAX_FRAMES, minFrames = MIN_FRAMES, timeoutMs = 20000, exec = null, now = Date.now } = {}) {
    this.root = root;
    this.ffmpeg = String(ffmpeg || process.env.DFL_FFMPEG || '');


    const ceiling = Math.max(1, Math.min(MAX_FRAMES, Number(maxFrames) || MAX_FRAMES));
    const floor = Math.max(1, Math.min(ceiling, Number(minFrames) || MIN_FRAMES));
    this.minFrames = floor;
    this.maxFrames = ceiling;
    this.timeoutMs = Math.max(3000, Number(timeoutMs) || 20000);
    this.exec = exec || run;
    this.now = now;
    this.ready = '';
  }
  dir() { return this.root ? path.join(this.root, 'data', 'stickers', 'frames') : ''; }
  async binary() {
    if (this.ready) return this.ready;
    const dir = this.dir();
    if (!dir) throw Error('FRAMES_NO_ROOT');
    this.ready = await probeFfmpeg({ exec: this.exec, probeFile: path.join(dir, 'probe.jpg'),
      candidates: [this.ffmpeg, ...pathFfmpeg(), ...bundledFfmpeg()] });
    return this.ready;
  }
  trim() {
    try {
      const dir = this.dir();
      const files = fs.readdirSync(dir).filter(name => name.endsWith('.jpg'))
        .map(name => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const file of files.slice(MAX_KEEP_FILES)) fs.rmSync(path.join(dir, file.name), { force: true });
    } catch {                                               }
  }

  cached(id) {
    try {
      return fs.readdirSync(this.dir())
        .filter(name => name.startsWith(`${id}-`) && name.endsWith('.jpg'))
        .sort().map(name => path.join(this.dir(), name))
        .filter(file => fs.statSync(file).size > 0);
    } catch { return []; }
  }


  inspect(file) {
    try {
      if (!file || !fs.existsSync(file)) return null;
      return readGifInfo(fs.readFileSync(file));
    } catch { return null; }
  }

  sampled(frames) { return frameCountFor({ frames, min: this.minFrames, max: this.maxFrames }); }
  async grab(file, id) {
    if (!this.root) throw Error('FRAMES_NO_ROOT');
    if (!file || !fs.existsSync(file)) throw Error('STICKER_SOURCE_MISSING');
    const dir = this.dir();
    fs.mkdirSync(dir, { recursive: true });
    let info = null;
    try { info = readGifInfo(fs.readFileSync(file)); } catch { info = null; }
    const binary = await this.binary();
    const wanted = frameCountFor({ frames: info?.frames || 0, min: this.minFrames, max: this.maxFrames });
    const indices = frameIndices({ frames: info?.frames || 0, count: wanted });
    const pattern = path.join(dir, `${id}-%02d.jpg`);
    const collected = () => this.cached(id);

    if (indices.length) {
      const filter = `select='${indices.map(n => `eq(n\\,${n})`).join('+')}'`;
      try {
        await this.exec(binary, ['-hide_banner', '-loglevel', 'error', '-i', file,
          '-vf', filter, '-fps_mode', 'vfr', '-frames:v', String(indices.length), '-q:v', '3', '-y', pattern],
          { timeout: this.timeoutMs, maxBuffer: 1 << 22 });
      } catch {                                     }
    }
    if (!collected().length) {


      const seconds = info?.durationMs ? Math.max(0.1, info.durationMs / 1000) : 2;
      const slots = indices.length || wanted;
      for (let i = 0; i < slots; i++) {
        const at = (seconds * (i + 0.5) / slots).toFixed(2);
        const out = path.join(dir, `${id}-${String(i + 1).padStart(2, '0')}.jpg`);
        try {
          await this.exec(binary, ['-hide_banner', '-loglevel', 'error', '-ss', at, '-i', file,
            '-frames:v', '1', '-q:v', '3', '-y', out], { timeout: this.timeoutMs, maxBuffer: 1 << 22 });
        } catch {                                }
      }
    }
    const frames = collected();
    if (!frames.length) throw Error('FRAMES_EXTRACT_FAILED');
    this.trim();
    return { frames, info: info || null, wanted };
  }
}
