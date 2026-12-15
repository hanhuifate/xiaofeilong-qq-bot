


import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';


const HERE = path.dirname(fileURLToPath(import.meta.url));


export function edgeFfmpegCandidates({root = HERE} = {}) {
  return [
    path.join(root, 'runtime', 'ffmpeg.exe'),
    'D:/tools/Python 3.11.9/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe',
    "./runtime/optional/DafeilongVoice/tools/ffmpeg.exe"
  ];
}

export function pickFfmpeg({root, exists = (p) => fs.existsSync(p)} = {}) {
  for (const p of edgeFfmpegCandidates({root})) if (exists(p)) return p;
  return '';
}


export function edgeProsodyFromTone(tone, speed = 1) {
  const text = String(tone || '');
  let rate = 0;
  let pitch = 0;
  const hits = [];
  if (/慢|放缓|拖|沉住|平稳/.test(text)) { rate -= 10; hits.push('慢'); }
  if (/快|急|干脆|一口气|利落/.test(text)) { rate += 8; hits.push('快'); }
  if (/压低|低下去|发虚|收住|往下|沉|闷/.test(text)) { pitch -= 3; hits.push('压低'); }
  if (/上扬|挑|得意|扬起来|亮/.test(text)) { pitch += 2; hits.push('上扬'); }


  const fromSpeed = Math.round(((Number(speed) || 1) - 1) * 100);
  const totalRate = Math.max(-35, Math.min(35, rate + fromSpeed));
  return {
    rate: `${totalRate >= 0 ? '+' : ''}${totalRate}%`,
    pitch: `${pitch >= 0 ? '+' : ''}${pitch}Hz`,
    hits,
    instruction: text
  };
}

function wavSecondsOf(file) {
  try {
    const buf = fs.readFileSync(file);

    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return 0;
    let p = 12;
    let byteRate = 0;
    while (p + 8 <= buf.length) {
      const id = buf.toString('ascii', p, p + 4);
      const size = buf.readUInt32LE(p + 4);
      if (id === 'fmt ') byteRate = buf.readUInt32LE(p + 16);
      if (id === 'data') return byteRate ? size / byteRate : 0;
      p += 8 + size + (size % 2);
    }
  } catch {                    }
  return 0;
}

export class EdgeVoiceSynthesizer {


  constructor(cfg = {}, deps = {}) {
    this.config = cfg;
    this.run = deps.run || null;
    this.exists = deps.exists || ((p) => fs.existsSync(p));
    this.voice = String(cfg.voice || 'zh-CN-XiaoyiNeural');
    this.moduleDir = String(cfg.moduleDir || "./runtime/optional/DafeilongVoice/tools/edge-tts");
    this.python = String(cfg.pythonPath || 'D:/tools/Python 3.11.9/python.exe');
    this.script = String(cfg.scriptPath || path.join(HERE, 'edge-tts-synth.py'));
    this.outputDir = String(cfg.outputDir || "./runtime/optional/DafeilongVoice/speech-output");
    this.timeoutMs = Number(cfg.timeoutSeconds || 90) * 1000;
  }

  status() {
    return {provider: 'edge-tts', ready: this.exists(this.moduleDir), voice: this.voice};
  }


  async synthesize(text, options = {}) {
    const clean = String(text || '').trim();
    if (!clean) throw new Error('EDGE_TEXT_EMPTY');
    const opts = typeof options === 'string' ? {} : (options || {});
    const prosody = edgeProsodyFromTone(opts.instruction || '', opts.speed);
    const voice = String(opts.voice || this.voice);
    const tmp = path.join(os.tmpdir(), `dsh-edge-${randomUUID()}`);
    const textFile = `${tmp}.txt`;
    const mp3 = `${tmp}.mp3`;
    const wav = `${tmp}.wav`;
    fs.mkdirSync(this.outputDir, {recursive: true});
    const final = path.join(this.outputDir, `edge-${Date.now()}-${randomUUID().slice(0, 8)}.wav`);
    try {
      fs.writeFileSync(textFile, clean, 'utf8');
      await this.#exec(this.python, [
        this.script,
        '--module-dir', this.moduleDir,
        '--text-file', textFile,
        '--voice', voice,


        `--rate=${prosody.rate}`,
        `--pitch=${prosody.pitch}`,
        '--out', mp3
      ]);
      if (!this.exists(mp3)) throw new Error('EDGE_NO_OUTPUT');
      const ffmpeg = pickFfmpeg({root: HERE, exists: this.exists});
      if (!ffmpeg) throw new Error('EDGE_NO_FFMPEG');
      await this.#exec(ffmpeg, ['-hide_banner', '-y', '-i', mp3, '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', wav]);
      fs.copyFileSync(wav, final);
      return {
        file: final,
        provider: 'edge-tts',
        voice,
        sampleRate: 44100,
        durationSeconds: wavSecondsOf(final),
        prosody,
        note: prosody.hits.length
          ? `晓伊念的（语速 ${prosody.rate}、音高 ${prosody.pitch}；本来那句语气指令 edge 吃不下，只按关键词 ${prosody.hits.join('/')} 折了一半）`
          : `晓伊念的（语速 ${prosody.rate}、音高 ${prosody.pitch}；edge 没有语气指令，她写的那句 tone 没生效）`
      };
    } finally {
      for (const f of [textFile, mp3, wav]) { try { fs.unlinkSync(f); } catch {                } }
    }
  }

  #exec(cmd, args) {
    if (this.run) return this.run(cmd, args);
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
      let tail = '';
      const timer = setTimeout(() => { try { child.kill(); } catch {            } reject(new Error('EDGE_TIMEOUT')); }, this.timeoutMs);
      child.stdout.on('data', (x) => { tail = (tail + x.toString()).slice(-800); });
      child.stderr.on('data', (x) => { tail = (tail + x.toString()).slice(-800); });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(tail);
        else reject(new Error(`EDGE_EXIT_${code} ${tail.slice(-300)}`));
      });
    });
  }
}
