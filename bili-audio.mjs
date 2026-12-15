


import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { bundledFfmpeg, pathFfmpeg, probeFfmpeg } from './ffmpeg.mjs';


const run = (file, args, opts = {}) => promisify(execFile)(file, args, {windowsHide: true, ...opts});


export const MAX_SEGMENT_SECONDS = 180;
export const DEFAULT_SEGMENT_SECONDS = 45;


export function pickAudioTrack(tracks = [], { prefer = 'low' } = {}) {
  const list = (tracks || []).filter(t => t && t.url && !t.drm);
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => (Number(a.bandwidth) || 0) - (Number(b.bandwidth) || 0));
  return prefer === 'high' ? sorted[sorted.length - 1] : sorted[0];
}


export function clampRange({ start = 0, duration = 0, end = 0, seconds = DEFAULT_SEGMENT_SECONDS } = {}) {
  const total = Math.max(0, Number(duration) || 0);
  let from = Math.max(0, Number(start) || 0);
  if (total && from >= total) from = Math.max(0, total - 1);
  let to = Number(end) > 0 ? Number(end) : from + Math.max(1, Number(seconds) || DEFAULT_SEGMENT_SECONDS);
  if (total) to = Math.min(total, to);
  to = Math.min(to, from + MAX_SEGMENT_SECONDS);
  if (to - from < 1) to = Math.min(total || from + 1, from + 1);
  return { start: Math.round(from * 100) / 100, end: Math.round(to * 100) / 100,
    seconds: Math.round((to - from) * 100) / 100 };
}


export function segmentKey({ bvid, page = 1, cid = 0, start = 0, end = 0, trackId = 0, bitrate = 0 }) {
  return createHash('sha1')
    .update([bvid, page, cid, Number(start).toFixed(2), Number(end).toFixed(2), trackId, bitrate].join('|'))
    .digest('hex').slice(0, 16);
}

export class BiliAudio {
  constructor({ client, root = '', ffmpeg = '', timeoutMs = 90000, cacheDir = '', maxFiles = 240,
    asr = null, asrModel = '', asrDevice = 'cuda', pythonPath = '', now = Date.now, exec = null,
    hear = null } = {}) {
    this.client = client;
    this.root = root;
    this.ffmpeg = String(ffmpeg || process.env.DFL_FFMPEG || '');
    this.timeoutMs = Math.max(10000, Number(timeoutMs) || 90000);
    this.cacheDir = cacheDir || (root ? path.join(root, 'data/bili-audio') : '');
    this.maxFiles = Math.max(20, Number(maxFiles) || 240);
    this.asr = asr;
    this.asrModel = String(asrModel || '');
    this.asrDevice = String(asrDevice || 'cuda');


    this.hear = hear;
    this.pythonPath = String(pythonPath || '');
    this.now = now;
    this.exec = exec || run;
    this.ready = '';


    this.hearsAudio = false;
    this.inflight = new Map();
    if (this.cacheDir) fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  #segmentDir() { return path.join(this.cacheDir, 'segments'); }

  #metadataDir() { return path.join(this.cacheDir, 'index'); }

  async #binary() {
    if (this.ready) return this.ready;
    if (!this.cacheDir) throw Error('AUDIO_NO_ROOT');
    fs.mkdirSync(this.#segmentDir(), { recursive: true });
    this.ready = await probeFfmpeg({ exec: this.exec, probeFile: path.join(this.cacheDir, 'probe.jpg'),
      candidates: [this.ffmpeg, ...pathFfmpeg(), ...bundledFfmpeg()] });
    return this.ready;
  }

  #trim() {
    try {
      const files = fs.readdirSync(this.#segmentDir())
        .map(name => ({ name, at: fs.statSync(path.join(this.#segmentDir(), name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const file of files.slice(this.maxFiles)) fs.rmSync(path.join(this.#segmentDir(), file.name), { force: true });
    } catch {                     }
  }


  async probe({ bvid, page = 1 } = {}) {
    const id = String(bvid || '').trim();
    if (!/^BV[0-9A-Za-z]{10}$/.test(id)) throw Error('BILI_BVID_INVALID');
    const info = await this.client.video({ bvid: id });
    const index = Math.max(1, Number(page) || 1);
    const part = (info.pages || []).find(p => Number(p.page) === index) || (info.pages || [])[0] || null;
    const cid = Number(part?.cid) || Number(info.cid) || 0;
    if (!cid) return { ok: false, code: 'AUDIO_NO_PAGE', bvid: id, page: index };
    const play = await this.client.playurl({ bvid: id, cid });
    const tracks = (play.audio || []).filter(t => t.url);
    const usable = pickAudioTrack(tracks, { prefer: 'low' });
    return {
      ok: !!usable, bvid: id, page: index, cid,
      title: String(part?.part || info.title || ''), duration: Number(part?.duration) || Number(info.duration) || 0,
      pages: (info.pages || []).map(p => ({ page: p.page, title: p.part, duration: p.duration, cid: p.cid })),
      quality: play.quality,
      tracks: tracks.map(t => ({ id: t.id, codecs: t.codecs, bandwidth: t.bandwidth, drm: !!t.drm })),
      chosen: usable ? { id: usable.id, codecs: usable.codecs, bandwidth: usable.bandwidth } : null,
      ...(usable ? {} : { code: tracks.length ? 'AUDIO_TRACK_PROTECTED' : 'AUDIO_NO_TRACK',
        note: tracks.length ? '有音轨但受保护，不去解密。' : '这个视频没有可用的独立音轨。' })
    };
  }


  async fetchSegment({ bvid, page = 1, start = 0, end = 0, seconds = DEFAULT_SEGMENT_SECONDS,
    trackId = 0, reuse = true } = {}) {
    const probe = await this.probe({ bvid, page });
    if (!probe.ok) return { ok: false, state: 'unavailable', ...probe };
    const range = clampRange({ start, duration: probe.duration, end, seconds });
    if (range.seconds < 1) return { ok: false, state: 'unavailable', code: 'AUDIO_RANGE_INVALID', ...probe };
    const track = probe.tracks.find(t => Number(t.id) === Number(trackId)) || probe.chosen;
    const key = segmentKey({ bvid, page: probe.page, cid: probe.cid, start: range.start, end: range.end,
      trackId: track.id, bitrate: track.bandwidth });
    const wav = path.join(this.#segmentDir(), `${key}.wav`);
    const mp3 = path.join(this.#segmentDir(), `${key}.mp3`);
    const meta = path.join(this.#segmentDir(), `${key}.json`);
    if (reuse && fs.existsSync(wav) && fs.existsSync(meta)) {
      try {
        const saved = JSON.parse(fs.readFileSync(meta, 'utf8'));
        return { ...saved, cached: true, state: 'downloaded' };
      } catch {                   }
    }
    if (this.inflight.has(key)) return this.inflight.get(key);
    const work = this.#cut({ bvid, probe, range, track, key, wav, mp3, meta })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, work);
    return work;
  }

  async #cut({ bvid, probe, range, track, key, wav, mp3, meta }) {
    const ffmpeg = await this.#binary();

    let fresh;
    try {
      const play = await this.client.playurl({ bvid, cid: probe.cid });
      fresh = (play.audio || []).find(t => Number(t.id) === Number(track.id) && t.url)
        || pickAudioTrack((play.audio || []).filter(t => t.url), { prefer: 'low' });
    } catch (error) {
      return { ok: false, state: 'failed', code: 'AUDIO_PLAYURL_FAILED', detail: String(error.message || error),
        bvid, page: probe.page, cid: probe.cid, range, track };
    }
    if (!fresh?.url) return { ok: false, state: 'unavailable', code: 'AUDIO_NO_TRACK', bvid, page: probe.page, cid: probe.cid, range };
    const headers = 'Referer: https://www.bilibili.com/\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0\r\n';


    const urls = (Array.isArray(fresh.urls) && fresh.urls.length ? fresh.urls : [fresh.url]).filter(Boolean);
    let streamUrl = urls[0];
    let lastError = null;
    const cut = async (args, out) => {
      for (const url of [streamUrl, ...urls.filter(u => u !== streamUrl)]) {
        try {
          const filled = args.map(arg => (arg === '@url' ? url : arg));
          await this.exec(ffmpeg, filled, { timeout: this.timeoutMs, maxBuffer: 1 << 24 });
          if (fs.existsSync(out) && fs.statSync(out).size > 1024) {
            streamUrl = url;
            return true;
          }
          lastError = Error('AUDIO_SEGMENT_EMPTY');
        } catch (error) {
          lastError = error;
        }
        try { fs.rmSync(out, { force: true }); } catch {                     }
      }
      return false;
    };
    const started = this.now();
    try {

      const ok = await cut(['-hide_banner', '-loglevel', 'error',
        '-ss', String(range.start), '-t', String(range.seconds),
        '-headers', headers, '-i', '@url',
        '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-y', wav], wav);
      if (!ok) {
        const message = String(lastError?.message || lastError || '');
        const code = /timed? ?out/i.test(message) ? 'AUDIO_SEGMENT_TIMEOUT'
          : /403|401/.test(message) ? 'AUDIO_SEGMENT_FORBIDDEN'
          : 'AUDIO_SEGMENT_FAILED';
        return { ok: false, state: 'failed', code, detail: message.slice(0, 300),
          bvid, page: probe.page, cid: probe.cid, range, track };
      }
      await this.exec(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', wav,
        '-ac', '1', '-ar', '16000', '-b:a', '32k', '-y', mp3], { timeout: this.timeoutMs, maxBuffer: 1 << 24 })
        .catch(() => {                   });
      const record = {
        ok: true, state: 'downloaded', bvid, page: probe.page, cid: probe.cid,
        title: probe.title, videoDuration: probe.duration,
        range, track: { id: track.id, codecs: track.codecs, bandwidth: track.bandwidth },
        wav, mp3: fs.existsSync(mp3) ? mp3 : '',
        bytes: fs.statSync(wav).size, key, at: this.now(), elapsedMs: this.now() - started,
        cachePolicy: 'D:/…/data/bili-audio/segments，文件名含 bvid/cid/区间/音轨指纹'
      };
      fs.writeFileSync(meta, JSON.stringify(record, null, 1));
      this.#trim();
      return record;
    } catch (error) {
      const message = String(error.message || error);
      const code = /timed? ?out/i.test(message) ? 'AUDIO_SEGMENT_TIMEOUT'
        : /403|401/.test(message) ? 'AUDIO_SEGMENT_FORBIDDEN'
        : 'AUDIO_SEGMENT_FAILED';
      return { ok: false, state: 'failed', code, detail: message.slice(0, 300),
        bvid, page: probe.page, cid: probe.cid, range, track };
    }
  }


  async transcribe({ audio, language = 'zh' } = {}) {
    if (!audio || !fs.existsSync(audio)) return { ok: false, state: 'failed', code: 'AUDIO_FILE_MISSING' };
    if (!this.asr) return { ok: false, state: 'unavailable', code: 'ASR_DISABLED',
      note: '本地转写服务没启用，只能说明"有音频但没转写"。' };
    try {
      const result = await this.asr.transcribe({ audio, language, model: this.asrModel,
        device: this.asrDevice, compute: this.asrDevice === 'cuda' ? 'float16' : 'int8' });
      return result.ok ? { ok: true, state: 'transcribed', ...result } : { ok: false, state: 'failed', ...result };
    } catch (error) {
      return { ok: false, state: 'failed', code: 'ASR_FAILED', detail: String(error.message || error).slice(0, 300) };
    }
  }


  canHearAudio() { return this.hearsAudio === true; }


  #videoDir() { return path.join(this.cacheDir, 'video'); }

  #trimVideo() {
    try {
      const dir = this.#videoDir();
      const files = fs.readdirSync(dir)
        .map(name => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const file of files.slice(this.maxFiles)) fs.rmSync(path.join(dir, file.name), { force: true });
    } catch {                     }
  }


  async extractFromFile({ file = '', maxSeconds = 0 } = {}) {
    const src = String(file || '');
    if (!src || !fs.existsSync(src)) return { ok: false, state: 'failed', code: 'AUDIO_FILE_MISSING' };
    if (!this.cacheDir) return { ok: false, state: 'failed', code: 'AUDIO_NO_ROOT' };
    let ffmpeg = '';
    try {
      ffmpeg = await this.#binary();
    } catch (error) {
      return { ok: false, state: 'unavailable', code: 'AUDIO_FFMPEG_MISSING',
        detail: String(error?.message || error).slice(0, 200) };
    }
    const stat = fs.statSync(src);
    const cap = Math.max(0, Number(maxSeconds) || 0);
    const key = createHash('sha1')
      .update(`${path.basename(src)}:${stat.size}:${Math.round(stat.mtimeMs)}:${cap}`)
      .digest('hex').slice(0, 16);
    const dir = this.#videoDir();
    fs.mkdirSync(dir, { recursive: true });
    const wav = path.join(dir, `${key}.wav`);
    const secondsOf = p => Math.max(0, Math.round((fs.statSync(p).size - 44) / 32000));
    if (fs.existsSync(wav) && fs.statSync(wav).size > 1024) {
      const seconds = secondsOf(wav);
      return { ok: true, state: 'cached', code: 'AUDIO_FROM_FILE', wav, key, seconds,
        truncated: cap > 0 && seconds >= cap - 1, cached: true };
    }
    const started = this.now();
    try {
      const args = ['-hide_banner', '-loglevel', 'error', '-i', src, '-vn',
        ...(cap ? ['-t', String(cap)] : []),
        '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-y', wav];
      await this.exec(ffmpeg, args, { timeout: this.timeoutMs, maxBuffer: 1 << 24 });
    } catch (error) {
      const message = String(error?.stderr || error?.message || error);


      const code = /does not contain any stream|no audio/i.test(message) ? 'AUDIO_NO_TRACK'
        : /timed? ?out/i.test(message) ? 'AUDIO_EXTRACT_TIMEOUT'
          : 'AUDIO_EXTRACT_FAILED';
      return { ok: false, state: code === 'AUDIO_NO_TRACK' ? 'unavailable' : 'failed',
        code, detail: message.slice(0, 300), key };
    }
    if (!fs.existsSync(wav) || fs.statSync(wav).size <= 1024) {
      return { ok: false, state: 'unavailable', code: 'AUDIO_NO_TRACK', key,
        note: '这条视频没有音轨（或者只有静音）。' };
    }
    const seconds = secondsOf(wav);
    this.#trimVideo();
    return { ok: true, state: 'downloaded', code: 'AUDIO_FROM_FILE', wav, key, seconds,
      truncated: cap > 0 && seconds >= cap - 1, cached: false, elapsedMs: this.now() - started };
  }


  async transcribeFile({ file = '', language = 'zh', maxSeconds = 0 } = {}) {
    const seg = await this.extractFromFile({ file, maxSeconds });
    if (!seg.ok) return { ...seg, language };
    const tr = await this.transcribe({ audio: seg.wav, language });
    return { ...tr, language, wav: seg.wav, key: seg.key, seconds: seg.seconds,
      truncated: !!seg.truncated, extractCached: !!seg.cached };
  }


  segmentFile(key) {
    const k = String(key || '');
    if (!/^[0-9a-f]{16}$/.test(k)) return '';
    const dir = this.#segmentDir();
    const mp3 = path.join(dir, `${k}.mp3`);
    if (fs.existsSync(mp3) && fs.statSync(mp3).size > 1024) return mp3;
    const wav = path.join(dir, `${k}.wav`);
    if (fs.existsSync(wav)) return wav;
    return '';
  }


  async hearSound({ audio, focus = 'sound', timeoutSeconds = 0, transcript = '' } = {}) {
    if (!audio || !fs.existsSync(audio)) return { ok: false, state: 'failed', code: 'AUDIO_FILE_MISSING' };
    if (!this.hear) {
      return { ok: false, state: 'unavailable', code: 'HEAR_DISABLED', heardByAudioModel: false,
        note: '本机没有启用音频理解模型，只能给转写和声学测量，不能判断配乐、音效和语气。' };
    }
    const result = await this.hear.analyze({ audio, focus, timeoutSeconds, transcript });
    if (!result.ok) {
      return { ok: false, state: 'failed', code: result.error || 'HEAR_FAILED',
        heardByAudioModel: false, detail: String(result.stderrTail || '').slice(0, 300) };
    }
    return {
      ok: true, state: 'understood',
      heardByAudioModel: true,
      engine: result.engine || 'qwen2-audio',
      model: result.model || '', modelDir: result.modelDir || '', quant: result.quant || '',
      device: result.device || '', focus: result.focus || focus,

      audioSeconds: Number(result.audioSeconds) || 0,
      heardSeconds: Number(result.heardSeconds) || 0,


      chunks: Number(result.chunks) || 0,
      chunkSeconds: Number(result.chunkSeconds) || 0,
      truncated: !!result.truncated,
      inputFrames: Number(result.inputFrames) || 0,
      answer: String(result.answer || '').slice(0, 1200),

      speechCheck: result.speechCheck || null,
      unsure: !!result.unsure,
      elapsedSeconds: Number(result.elapsedSeconds) || 0
    };
  }

  status() {
    return {
      cacheDir: this.cacheDir,
      hearsAudio: this.canHearAudio(),
      segments: (() => { try { return fs.readdirSync(this.#segmentDir()).filter(n => n.endsWith('.wav')).length; } catch { return 0; } })(),
      asr: this.asr?.status ? this.asr.status() : { enabled: false },
      hear: this.hear?.status ? this.hear.status() : { enabled: false },
      limits: { maxSegmentSeconds: MAX_SEGMENT_SECONDS, defaultSegmentSeconds: DEFAULT_SEGMENT_SECONDS },
      note: 'cacheDir 在 D 盘；片段按 bvid/cid/区间/音轨版本命名，换分P或换音轨不会串。'
    };
  }
}
