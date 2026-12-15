


import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {SCORE_MOODS} from './studio-craft-tools.mjs';


const HERE = path.dirname(fileURLToPath(import.meta.url));

const TICKS_PER_QUARTER = 480;

function vlq(n) {
  const out = [n & 0x7f];
  n >>= 7;
  while (n > 0) { out.unshift((n & 0x7f) | 0x80); n >>= 7; }
  return out;
}

function trackChunk(events) {
  const sorted = [...events].sort((a, b) => a.tick - b.tick || a.bytes[0] - b.bytes[0]);
  const data = [];
  let last = 0;
  for (const ev of sorted) { data.push(...vlq(ev.tick - last), ...ev.bytes); last = ev.tick; }
  data.push(0x00, 0xff, 0x2f, 0x00);
  const head = [0x4d, 0x54, 0x72, 0x6b];
  const len = data.length;
  return [...head, (len >> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff, ...data];
}

const on = (ch, note, vel) => ({bytes: [0x90 | ch, note & 0x7f, Math.max(1, Math.min(127, Math.round(vel)))]});
const off = (ch, note) => ({bytes: [0x80 | ch, note & 0x7f, 0x40]});


export function scoreToMidiBuffer(mood, seconds) {
  const cfg = SCORE_MOODS[mood] || SCORE_MOODS['冷静科技'];
  const secs = Math.max(4, Math.min(120, Number(seconds) || 34));
  const beat = 60 / cfg.bpm;
  const bar = beat * 4;
  const bars = Math.ceil(secs / bar);
  const tick = (t) => Math.round((t / beat) * TICKS_PER_QUARTER);
  const events = [];

  for (let b = 0; b < bars; b++) {
    const chord = cfg.chords[b % cfg.chords.length];
    const t0 = b * bar;
    if (t0 >= secs) break;
    events.push({tick: tick(t0), ...on(0, chord[0] - 12, 78)});
    events.push({tick: tick(t0 + Math.min(bar * 0.85, secs - t0)), ...off(0, chord[0] - 12)});
    for (const n of chord) {
      events.push({tick: tick(t0), ...on(1, n, 62)});
      events.push({tick: tick(t0 + Math.min(bar * 0.9, secs - t0)), ...off(1, n)});
    }
    const mel = cfg.lead[b % cfg.lead.length];
    events.push({tick: tick(t0), ...on(3, mel, 84)});
    events.push({tick: tick(t0 + Math.min(bar * 0.7, secs - t0)), ...off(3, mel)});
    const dm = cfg.drums || {kick: 0, snare: 0, hat: 0, hatEvery: 2};
    if (dm.kick > 0) for (const o of [0, 2]) {
      const t = t0 + o * beat;
      if (t < secs) events.push({tick: tick(t), ...on(9, 36, 60 + dm.kick * 200)});
    }
    if (dm.snare > 0) for (const o of [1, 3]) {
      const t = t0 + o * beat;
      if (t < secs) events.push({tick: tick(t), ...on(9, 38, 50 + dm.snare * 400)});
    }
    if (dm.hat > 0) for (let h = 0; h < 8; h += (dm.hatEvery || 2) === 1 ? 1 : 2) {
      const t = t0 + h * (beat / 2);
      if (t < secs) events.push({tick: tick(t), ...on(9, 42, 40 + dm.hat * 1500)});
    }
  }

  const steps = Math.floor(secs / (beat / 2));
  for (let s = 0; s < steps; s++) {
    const b = Math.floor(s / 8);
    const chord = cfg.chords[b % cfg.chords.length];
    const note = chord[[0, 1, 2, 3][s % 4] % 3] + 12 * (s % 8 >= 4 ? 2 : 1);
    const t0 = s * (beat / 2);
    events.push({tick: tick(t0), ...on(2, note, 58)});
    events.push({tick: tick(t0 + beat / 2 * 0.6), ...off(2, note)});
  }

  const program = (ch, n) => ({tick: 0, bytes: [0xc0 | ch, n]});
  const all = [program(0, 33), program(1, 89), program(2, 11), program(3, 73), program(9, 0), ...events];
  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1,
    (TICKS_PER_QUARTER >> 8) & 0xff, TICKS_PER_QUARTER & 0xff];
  const body = trackChunk(all);
  return {midi: Buffer.from([...header, ...body]), bpm: cfg.bpm, bars, secs};
}

export function fluidsynthCandidates({tools = "./runtime/optional/DafeilongVoice/tools/fluidsynth"} = {}) {
  return [
    path.join(tools, 'bin', 'fluidsynth-v2.6.2-win10-x64-cpp11', 'bin', 'fluidsynth.exe'),
    path.join(tools, 'fluidsynth.exe'),
    'C:/Program Files/FluidSynth/bin/fluidsynth.exe'
  ];
}

export function soundFontCandidates({tools = "./runtime/optional/DafeilongVoice/tools", root = HERE} = {}) {
  return [
    path.join(root, 'runtime', 'TimGM6mb.sf2'),
    path.join(tools, 'TimGM6mb.sf2'),
    "./runtime/optional/DafeilongVoice/venvs/soulx/Lib/site-packages/pretty_midi/TimGM6mb.sf2"
  ];
}

export function pickFirst(list, exists = (p) => fs.existsSync(p)) {
  for (const p of list) if (p && exists(p)) return p;
  return '';
}

function runExec(cmd, args, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
    let tail = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {          } reject(new Error('SF2_TIMEOUT')); }, timeoutMs);
    child.stdout.on('data', (x) => { tail = (tail + x.toString()).slice(-800); });
    child.stderr.on('data', (x) => { tail = (tail + x.toString()).slice(-800); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(tail);
      else reject(new Error(`SF2_EXIT_${code} ${tail.slice(-300)}`));
    });
  });
}


export async function renderScoreSf2({dir, seconds, mood, deps = {}}) {
  const exists = deps.exists || ((p) => fs.existsSync(p));
  const run = deps.run || runExec;
  const fsynth = pickFirst(fluidsynthCandidates(deps), exists);
  const sf2 = pickFirst(soundFontCandidates(deps), exists);
  if (!fsynth) return {ok: false, code: 'SF2_NO_FLUIDSYNTH'};
  if (!sf2) return {ok: false, code: 'SF2_NO_SOUNDFONT'};
  const {midi, secs} = scoreToMidiBuffer(mood, seconds);
  fs.mkdirSync(dir, {recursive: true});
  const safeMood = String(mood || '冷静科技').replace(/[^\w\u4e00-\u9fa5-]/g, '');
  const stem = `score-sf2-${safeMood}-${Math.round(secs)}s`;
  const midFile = path.join(dir, `${stem}.mid`);
  const outFile = path.join(dir, `${stem}.wav`);
  fs.writeFileSync(midFile, midi);
  try {
    await run(fsynth, ['-ni', '-F', outFile, '-r', '44100', '-g', '0.6',
      '-o', 'synth.reverb.active=1', '-o', 'synth.reverb.room-size=0.7', '-o', 'synth.chorus.active=1',
      sf2, midFile]);
  } catch (error) {
    return {ok: false, code: 'SF2_RENDER_FAILED', detail: String(error?.message || error).slice(0, 200)};
  }
  if (!exists(outFile)) return {ok: false, code: 'SF2_NO_OUTPUT'};
  return {
    ok: true,
    file: outFile,
    midFile,
    seconds: secs,
    note: `配乐用外接音源奏的（fluidsynth + ${path.basename(sf2)}，${secs} 秒，乐器：指弹贝斯/铺底/颤音琴/长笛+鼓）`
  };
}
