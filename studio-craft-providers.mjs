


import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {prepareWorkspace, renderComposition, editJsonFrom} from './studio-remotion.mjs';


function renderFingerprint({mode, edit, scenesDir, atSecond, jobDir}) {
  const h = crypto.createHash('sha1');
  h.update(String(mode || ''));
  h.update(String(Number(atSecond) || 0));
  h.update(JSON.stringify(edit || {}));
  let files = [];
  try { files = fs.readdirSync(scenesDir).filter(f => /^Scene\d+\.tsx$/.test(f)).sort(); } catch {}
  for (const f of files) {
    h.update(f);
    try { h.update(fs.readFileSync(path.join(scenesDir, f), 'utf8')); } catch {}
  }


  const publicDir = path.join(jobDir || '', 'remotion', 'public');
  const safeRel = v => String(v || '').replace(/\\/g, '/').split('/')
    .filter(seg => seg && seg !== '.' && seg !== '..').join('/');
  const assets = [];
  for (const s of (edit?.scenes || [])) {
    if (s?.image) assets.push(safeRel(s.image));
  }
  for (const t of (Array.isArray(edit?.audio) ? edit.audio : [])) {
    if (t?.path) assets.push(safeRel(t.path));
  }
  if (edit?.music) assets.push(safeRel(edit.music));
  for (const rel of assets.sort()) {
    h.update(rel);

    if (!rel) { h.update('missing'); continue; }
    try { h.update(fs.readFileSync(path.join(publicDir, rel))); } catch { h.update('missing'); }
  }
  return h.digest('hex');
}


const CHROME_OFF_WORDS = new Set(['none', 'bare', 'off', 'hidden', 'false', '0', 'no']);

export function chromeOffValue(value) {
  if (value === false || value === 0) return true;
  if (value === true || value === undefined || value === null) return false;
  return CHROME_OFF_WORDS.has(String(value).trim().toLowerCase());
}


export function chromeStateOf(scenesDir, {total = 0} = {}) {
  let files = [];
  try { files = fs.readdirSync(scenesDir).filter(f => /^Scene\d+\.tsx$/.test(f)).sort(); } catch {}
  const declared = new Map();
  for (const f of files) {
    const index = Number(f.match(/^Scene(\d+)\.tsx$/)[1]);
    let src = '';
    try { src = fs.readFileSync(path.join(scenesDir, f), 'utf8'); } catch { continue; }


    const m = src.match(/^export\s+const\s+chrome\s*=\s*([^;\n]+)/m);
    declared.set(index, m ? chromeOffValue(m[1].replace(/^['"`]|['"`]$/g, '')) : false);
  }
  const count = Math.max(Number(total) || 0, declared.size);
  const off = [...declared.entries()].filter(([, v]) => v).map(([i]) => i).sort((a, b) => a - b);
  const on = [];
  for (let i = 1; i <= count; i++) if (!declared.get(i)) on.push(i);
  const allOff = count > 0 && on.length === 0;
  let note;
  if (!count) note = '模板标签：还没有画面组件，页眉页脚仍会印。';
  else if (allOff) note = `模板标签：整片已关（${off.length}/${count} 镜声明 chrome='none'）`;
  else if (off.length) note = `模板标签：第 ${off.join('/')} 镜关掉了，第 ${on.join('/')} 镜仍会印页眉页脚`;
  else note = `模板标签：${count} 镜都还印页眉页脚（没写 \`export const chrome = 'none'\`）`;
  return {total: count, off, on, allOff, note};
}

const renderCacheFile = jobDir => path.join(jobDir, 'craft-render-cache.json');


const previewMetaFile = jobDir => path.join(jobDir, 'craft-preview.json');

function writePreviewMeta(jobDir, {atSecond, fps}) {
  try {
    fs.writeFileSync(previewMetaFile(jobDir), JSON.stringify({
      atSecond: Number.isFinite(Number(atSecond)) ? Number(atSecond) : null,
      fps: Number(fps) || 30, at: Date.now()
    }, null, 2), 'utf8');
  } catch {                              }
}

function readPreviewMeta(jobDir) {
  try {
    const j = JSON.parse(fs.readFileSync(previewMetaFile(jobDir), 'utf8'));
    if (j && typeof j === 'object') return j;
  } catch {              }
  return null;
}


async function probeOutput(file, cfg = {}) {
  try {
    if (!fs.existsSync(file)) return {ok: false};
    const {resolveFfmpeg} = await import('./studio-providers.mjs');
    const ff = await resolveFfmpeg({cfg});
    if (!ff) return {ok: false};
    const {execFile} = await import('node:child_process');
    const {promisify} = await import('node:util');
    let detail = '';
    try {
      await promisify(execFile)(ff, ['-hide_banner', '-i', file],
        {timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true});
    } catch (error) {

      detail = String(error?.stderr || error?.message || '');
    }
    if (!detail) return {ok: false};
    const dur = (detail.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/) || []);
    const durationS = dur.length
      ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3])
      : 0;
    const video = detail.match(/Stream #\d+:\d+.*?Video:.*?(\d{2,5})x(\d{2,5})/);
    return {
      ok: true,
      durationS,
      width: Number(video?.[1]) || 0,
      height: Number(video?.[2]) || 0,
      hasVideo: /Stream #\d+:\d+.*?Video:/.test(detail),
      hasAudio: /Stream #\d+:\d+.*?Audio:/.test(detail)
    };
  } catch {
    return {ok: false};
  }
}


const fileSig = p => {
  try {
    const st = fs.statSync(p);
    return `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch { return ''; }
};

function readRenderCache(jobDir) {
  try {
    const j = JSON.parse(fs.readFileSync(renderCacheFile(jobDir), 'utf8'));
    if (j && typeof j === 'object' && j.entries) return j;
  } catch {                }
  return {version: 1, entries: {}};
}

function writeRenderCache(jobDir, cache) {
  try {
    fs.mkdirSync(jobDir, {recursive: true});
    fs.writeFileSync(renderCacheFile(jobDir), JSON.stringify(cache, null, 2), 'utf8');
  } catch {                     }
}


export function craftRender({projectDir, workspace, cfg = {}, onNote = null} = {}) {
  return async function render({mode, atSecond, ctx = {}}) {
    const jobDir = path.resolve(ctx.jobDir || path.join(workspace, 'craft'));
    const remotionDir = path.join(jobDir, 'remotion');
    const scenesDir = path.resolve(ctx.scenesDir || path.join(jobDir, 'scenes'));
    const edit = ctx.edit;
    if (!edit || !Array.isArray(edit.scenes) || !edit.scenes.length) {
      return {ok: false, code: 'CRAFT_NO_EDIT',
        note: '还没有分镜，渲不出东西。先把分镜写好。'};
    }
    const isFinalEarly = mode === 'final';
    const outEarly = path.join(jobDir, isFinalEarly ? 'craft-final.mp4' : 'craft-preview.png');
    const key = renderFingerprint({mode, edit, scenesDir, atSecond, jobDir});
    const cache = readRenderCache(jobDir);
    const hit = cache.entries?.[key];
    if (hit?.path && fs.existsSync(hit.path) && fileSig(hit.path) === hit.sig) {
      const times = Number(hit.hits || 0) + 1;
      hit.hits = times;
      writeRenderCache(jobDir, cache);
      if (!isFinalEarly) writePreviewMeta(jobDir, {atSecond, fps: edit.fps});
      const savedSec = Math.round(Number(hit.ms || 0) / 1000);
      const chromeHit = chromeStateOf(scenesDir);
      return {ok: true, code: isFinalEarly ? 'CRAFT_RENDERED_FINAL' : 'CRAFT_RENDERED_PREVIEW',
        path: hit.path, reused: true,
        chrome: chromeHit,
        note: `**没有重渲**：她这次要的分镜、源码、时长和上次成功渲染**逐字节相同**，`
          + `直接复用上次的结果（省了约 ${savedSec} 秒）`,
        forModel: `这次要渲的东西和上次**完全一样**（源码、分镜表、时长都没变），`
          + `所以我没有白等一次渲染，直接把上次渲好的画面给你。`
          + `\n${chromeHit.note}。`
          + `\n**下一步必须调 craft_look 亲眼看**，不要凭想象判断。`
          + `\n（想改画面就先去改某一镜的 craft_write_scene —— 改了之后我一定会重渲。）`};
    }
    const prep = await prepareWorkspace({jobRemotionDir: remotionDir, projectDir,
      editJson: edit, scenesDir, onNote});
    if (!prep.ok) {
      return {ok: false, code: prep.code,
        note: `渲染环境不齐：缺 ${(prep.missing || []).join('、') || prep.code}`};
    }
    const isFinal = mode === 'final';
    const out = path.join(jobDir, isFinal ? 'craft-final.mp4' : 'craft-preview.png');
    const r = await renderComposition({jobRemotionDir: remotionDir,
      composition: 'FirstUpload', output: out,

      scale: isFinal ? 1 : 0.4, crf: isFinal ? 19 : 28,

      frame: isFinal ? null : Math.max(0, Math.round((Number(atSecond) || (edit.duration || 2) / 2) * (edit.fps || 30))),
      timeoutMs: isFinal ? 1800000 : 420000, onLog: null});
    if (!r.ok) {
      const detail = String(r.detail || r.code || '');
      return {ok: false, code: r.code,
        note: `渲染失败：${detail.slice(0, 260)}`,


        forModel: `渲染失败了。渲染器原话（这是唯一可信的线索）：\n${detail.slice(0, 400)}`
          + `\n先按原话定位再改；改完再 render。原话里点到哪个资源/哪一镜，就先查那里。`};
    }
    ctx.onRendered?.(out, isFinal);


    if (fs.existsSync(out)) {
      cache.entries[key] = {path: out, mode: isFinal ? 'final' : 'preview',
        ms: Number(r.elapsedMs) || 0, at: Date.now(), hits: 0, sig: fileSig(out)};
      writeRenderCache(jobDir, cache);

      if (!isFinal) writePreviewMeta(jobDir, {atSecond, fps: edit.fps});
    }


    const real = await probeOutput(out, cfg);
    const lengthNote = real.ok
      ? `成片 ${real.durationS.toFixed(1)} 秒、${real.width}x${real.height}，`
        + (real.hasAudio ? '**有声**' : '**没有音轨（默片）**')
      : '（没能读到成片时长）';

    const chrome = chromeStateOf(scenesDir, {total: prep.sceneCount || 0});
    return {ok: true, code: isFinal ? 'CRAFT_RENDERED_FINAL' : 'CRAFT_RENDERED_PREVIEW',
      path: out,
      chrome,
      note: `${isFinal ? '全片' : '预览帧'}渲好了：${isFinal ? lengthNote : '一帧'}（渲染花了 ${Math.round((r.elapsedMs || 0) / 1000)} 秒）`,
      forModel: `渲好了：${isFinal ? '全片 craft-final.mp4' : '预览帧 craft-preview.png'}。`
        + `\n${isFinal ? `**实测**：${lengthNote}。渲染耗时 ${Math.round((r.elapsedMs || 0) / 1000)} 秒 —— 这是等渲染的时间，不是片子长度，别拿它当片长。` : ''}`
        + `\n${chrome.note}。` + (chrome.allOff ? '' : '（要关就在那一镜的组件里加一行 `export const chrome = \'none\';`）')
        + (isFinal && !real.hasAudio
          ? `\n⚠️ 这一版**没有音轨**：音轨表里没有可用的音频（或者文件挂了）。先 craft_listen 确认，`
            + `必要时用 craft_speak / craft_music 重新铺一遍，再渲。`
          : '')
        + `\n**下一步必须调 craft_look 亲眼看**，不要凭想象判断。`
        + (prep.sceneCount ? `\n这次用上了你写的 ${prep.sceneCount} 个画面组件。` : `\n这次全用引擎自带原语（你还没写组件）。`)};
  };
}


export const LOOK_MAX_WIDTH = 1024;

export function craftLook({workspace, ffmpegPath = null, cfg = {}} = {}) {
  return async function look({atSeconds = [], count = 6, ctx = {}}) {
    const jobDir = path.resolve(ctx.jobDir || path.join(workspace, 'craft'));


    const stamp = file => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
    const finalFile = path.join(jobDir, 'craft-final.mp4');
    const stillFile = path.join(jobDir, 'craft-preview.png');
    const newest = [[finalFile, 'final'], [stillFile, 'preview']]
      .map(([file, kind]) => ({file, kind, at: stamp(file)}))
      .filter(item => item.at > 0)
      .sort((a, b) => b.at - a.at)[0] || null;
    const video = newest?.kind === 'final' ? newest.file : '';
    const still = newest?.kind === 'preview' ? newest.file : '';
    const clock = at => new Date(Number(at)).toLocaleString('sv-SE', {timeZone: 'Asia/Shanghai'}).slice(0, 16);
    const which = newest
      ? `\n（你看的是 ${clock(newest.at)} 渲出来的`
        + `${newest.kind === 'final' ? '**全片**' : '**预览帧**'}`
        + `${newest.kind === 'preview' && stamp(finalFile)
          ? `；更早那份全片是 ${clock(stamp(finalFile))} 渲的，已经过时，我没拿它` : ''}）`
      : '';
    const framesDir = path.join(jobDir, 'frames');
    fs.mkdirSync(framesDir, {recursive: true});

    if (fs.existsSync(video)) {


      const real = await probeOutput(video, ctx.cfg || cfg);
      const dur = real.ok ? real.durationS : 0;
      const beyond = dur > 0 ? atSeconds.filter(s => Number(s) > dur + 0.05) : [];
      if (dur > 0 && atSeconds.length && beyond.length === atSeconds.length) {
        return {ok: false, code: 'CRAFT_LOOK_BEYOND_LENGTH',
          note: `这支片子只有 ${dur.toFixed(1)} 秒，你要的 ${beyond.join('、')} 秒都在片长之外`,
          durationS: dur,
          forModel: `这支成片**实测只有 ${dur.toFixed(1)} 秒**，你要的 ${beyond.join('、')} 秒`
            + `已经超出片尾，那里没有画面可抽 —— 不是抽帧坏了，是这些时刻不存在。`
            + `\n想确认"片子是不是比剧本长、尾部有没有多余空场"，看这个数字就够：`
            + `片长 ${dur.toFixed(1)} 秒。要在这之内重抽，就填 ${Math.max(0, dur - 2).toFixed(1)} 秒以内的时刻。`};
      }


      const bin = ffmpegPath || await resolveFfmpegPath();
      const spread = Math.max(1, Math.min(8, Number(count) || 6));
      const want = atSeconds.length
        ? atSeconds.filter(s => !beyond.includes(s))
        : (dur > 0
          ? Array.from({length: spread}, (_, i) => Number(((dur * (i + 0.5)) / spread).toFixed(2)))
          : []);
      try {
        const shots = await extractFramesAt(video, {dir: framesDir, atSeconds: want,
          ffmpeg: bin, maxWidth: LOOK_MAX_WIDTH});
        if (!shots.length) {
          return {ok: false, code: 'CRAFT_LOOK_NO_FRAMES',
            note: `抽帧没成功（${bin ? path.basename(bin) : 'ffmpeg'} 一帧都没写出来）`,
            forModel: `抽帧这一步没出图（用的是 ${bin || 'ffmpeg'}，要抽 ${
              want.length ? want.join('、') : '若干'} 秒）。这不是"画面没问题"的证据，`
              + `别据此判断画面。再调一次 craft_look 试试；还不行就把这个错误原话告诉主人。`};
        }
        const images = shots.slice(0, 8);


        const asked = atSeconds.length;
        const missed = asked > images.length ? asked - images.length : 0;
        const cap = missed
          ? `\n**注意：你点名了 ${asked} 个时刻，一次最多只能发 ${images.length} 张，`
            + `后面 ${missed} 个没发给你。** 想全看就分批再调一次 \`craft_look\`。`
          : '';


        const beyondNote = beyond.length && dur > 0
          ? `\n**${beyond.join('、')} 秒超出片长（实测 ${dur.toFixed(1)} 秒），那里没有画面**：`
            + `这几个时刻没抽，别当成"看过了"。`
          : '';
        return {ok: true, code: 'CRAFT_LOOK_FRAMES', path: images[0],
          note: `看了 ${images.length} 张画面` + (missed ? `（你要了 ${asked} 个，截到 8）` : '')
            + (beyond.length ? `，${beyond.join('、')} 秒在片长之外` : ''),
          source: newest ? {file: newest.file, kind: newest.kind, at: newest.at} : null,
          durationS: dur || undefined,
          images,
          forModel: `给你 ${images.length} 张从成片里抽出来的真实画面`
            + `（${asked ? '按你指定的秒数' : '等距抽的'}）。${which}`
            + (dur > 0 ? `\n**这支成片实测 ${dur.toFixed(1)} 秒。**` : '')
            + `\n**就着这些图判断**：该出现的东西出现了没有？和字幕对得上吗？有没有把分镜说明文字当成画面打出来？`
            + cap + beyondNote};
      } catch (error) {
        return {ok: false, code: 'CRAFT_LOOK_FAILED',
          note: String(error?.message || error).slice(0, 160)};
      }
    }
    if (fs.existsSync(still)) {


      const meta = readPreviewMeta(jobDir);
      const frameAt = Number.isFinite(Number(meta?.atSecond)) ? Number(meta.atSecond) : null;
      const want = (Array.isArray(atSeconds) ? atSeconds : [])
        .map(Number).filter(n => Number.isFinite(n) && n >= 0);
      const frameNote = frameAt === null
        ? '（这一帧是第几秒渲的没记下来 —— 想精确看某秒就 craft_render mode=preview atSecond=Y。）'
        : `这一帧是**第 ${frameAt} 秒**。`;
      const wantedOther = want.filter(n => frameAt === null || Math.abs(n - frameAt) > 0.05);
      if (wantedOther.length) {
        return {ok: false, code: 'CRAFT_LOOK_STILL_OTHER_SECOND',
          path: still,
          source: newest ? {file: newest.file, kind: newest.kind, at: newest.at} : null,
          note: `你要的是 ${wantedOther.join('、')} 秒，手上只有第 ${frameAt === null ? '?' : frameAt} 秒那一张`,
          forModel: `${frameNote}你要的 ${wantedOther.join('、')} 秒这一版**没渲过**，`
            + `我不会把别的时刻的画面冒充成你要的那一秒。`
            + `\n要看那几个时刻，先 \`craft_render {mode:'preview', atSecond:${wantedOther[0]}}\`，`
            + `渲完再来看。想一次看全片就 \`craft_render {mode:'final'}\` 再 \`craft_look\`。`};
      }
      return {ok: true, code: 'CRAFT_LOOK_STILL', path: still, note: `看了预览帧（第 ${frameAt === null ? '?' : frameAt} 秒）`,
        source: newest ? {file: newest.file, kind: newest.kind, at: newest.at} : null,
        images: [still],
        forModel: `这是你刚渲的预览帧（${path.basename(still)}）。${frameNote}${which}`
          + `\n（预览帧只有这一秒，看不出动态；要看整片就 craft_render mode=final。）`
          + `看完决定要不要改。`};
    }
    return {ok: false, code: 'CRAFT_LOOK_NOTHING',
      note: '还没有渲过任何东西，没有画面可看',
      forModel: '你还没渲过东西。先调 craft_render（mode=preview 最快）再来看。'};
  };
}


async function extractFramesAt(video, {dir, atSeconds = [], ffmpeg = null, maxWidth = 0} = {}) {
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const {frameScaleArgs} = await import('./studio-providers.mjs');
  const run = (file, args, opts = {}) => promisify(execFile)(file, args, {windowsHide: true, ...opts});
  const bin = ffmpeg || await resolveFfmpegPath();
  const scale = frameScaleArgs(maxWidth);
  const out = [];
  for (const [i, sec] of atSeconds.slice(0, 10).entries()) {
    const file = path.join(dir, `at-${String(i).padStart(2, '0')}-${sec}s.jpg`);
    try {
      await run(bin, ['-v', 'error', '-ss', String(sec), '-i', video, '-frames:v', '1',
        ...scale, '-y', file], {timeout: 60000, windowsHide: true});
      if (fs.existsSync(file)) out.push(file);
    } catch {                   }
  }
  return out;
}

async function resolveFfmpegPath() {
  try {
    const {resolveFfmpeg} = await import('./studio-providers.mjs');
    return await resolveFfmpeg({cfg: {}});
  } catch { return 'ffmpeg'; }
}


export async function extractAudioTrack(video, {ffmpeg = null, dir = os.tmpdir(), run = null} = {}) {
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const spawn = run
    ? (file, args, opts = {}) => run(file, args, {windowsHide: true, ...opts})
    : (file, args, opts = {}) => promisify(execFile)(file, args, {windowsHide: true, ...opts});
  const bin = ffmpeg || await resolveFfmpegPath();
  const out = path.join(dir, `craft-listen-${process.pid}-${Date.now()}.wav`);

  const giveUp = (code, note) => {
    try { fs.rmSync(out, {force: true}); } catch {              }
    return {ok: false, code, note};
  };
  try {
    await spawn(bin, ['-v', 'error', '-i', video, '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'pcm_s16le', '-y', out], {timeout: 120000, maxBuffer: 1 << 24, windowsHide: true});
  } catch (error) {
    if (error?.code === 'ENOENT') return giveUp('CRAFT_LISTEN_NO_FFMPEG', `找不到 ffmpeg（${bin}）`);
    const msg = String(error?.stderr || error?.message || error).replace(/\s+/g, ' ').trim();
    return giveUp('CRAFT_LISTEN_NO_AUDIO', msg.slice(0, 200) || '抽音轨失败');
  }

  let size = 0;
  try { size = fs.statSync(out).size; } catch {             }
  if (size <= 44) return giveUp('CRAFT_LISTEN_NO_AUDIO', '成片里没有音轨（默片）');
  return {ok: true, file: out, temp: true};
}


export function craftListen({workspace, cfg = {}, rootDir = process.cwd(), extractTrack = null} = {}) {
  return async function listen({ctx = {}}) {
    const jobDir = path.resolve(ctx.jobDir || path.join(workspace, 'craft'));
    const video = path.join(jobDir, 'craft-final.mp4');
    if (!fs.existsSync(video)) {
      return {ok: false, code: 'CRAFT_LISTEN_NO_VIDEO',
        note: '还没有成片可以听（先 craft_render mode=final）'};
    }
    try {


      const track = await (extractTrack || extractAudioTrack)(video);
      if (!track?.ok) {
        const noAudio = track?.code === 'CRAFT_LISTEN_NO_AUDIO';
        return {ok: false, code: track?.code || 'CRAFT_LISTEN_NO_AUDIO',
          note: String(track?.note || '抽不出音轨').slice(0, 160),
          forModel: noAudio
            ? `这支成片里没有任何音轨（是默片），所以没法验人声。`
              + `如果你本意要有旁白或唱歌，先查那条轨有没有真的混进片子（路径、起点、音量）。`
            : `抽不出音轨：${track?.note || '未知原因'}。这一项先跳过，继续看画面。`};
      }
      const {AsrService} = await import('./asr.mjs');


      const asrCfg = cfg.asr || cfg.bili?.audio || {};
      if (asrCfg.cudaLibDir) process.env.DFL_CUDA_LIB_DIR = String(asrCfg.cudaLibDir);
      const svc = new AsrService({
        pythonPath: asrCfg.pythonPath || '',
        modelDir: asrCfg.modelDir || '',
        device: asrCfg.device || 'cuda',
        compute: asrCfg.compute || '',
        maxQueue: Number(asrCfg.maxQueue) || 4,
        timeoutSeconds: Number(asrCfg.timeoutSeconds) || 180,
        workerPath: asrCfg.workerPath || path.join(rootDir, 'asr-worker.py')
      });


      let result;
      try {
        result = await svc.transcribe({audio: track.file, language: 'zh'});
      } finally {

        try { await svc.stop?.(); } catch {               }

        if (track.temp) { try { fs.rmSync(track.file, {force: true}); } catch {               } }
      }
      if (result?.ok === false) {
        return {ok: false, code: 'CRAFT_LISTEN_FAILED',
          note: String(result.error || 'ASR 失败').slice(0, 160),
          forModel: `听不了（${result.error || '未知原因'}）。`
            + `如果这条片本来就只有纯器乐配乐，没有人声可听，那这一项不算问题，继续看画面就行。`};
      }
      const body = String(result?.text || '').trim();


      const tracks = Array.isArray(ctx.edit?.audio) ? ctx.edit.audio : [];
      const voices = tracks.filter(t => (t.kind || 'music') !== 'music');
      const trackLine = tracks.length
        ? `本片音轨：${tracks.map(t => `${t.kind || 'music'}@${t.from || 0}s(v=${t.volume ?? 1})`).join('、')}`
        : '本片没有音轨（无声）';
      return {ok: true, code: 'CRAFT_LISTEN_DONE',
        note: body ? `听到 ${body.length} 字` : '音轨里没有人声（纯配乐是正常的）',
        forModel: `${trackLine}\n`
          + (body
            ? `音轨转写：${body.slice(0, 600)}`
            : `音轨里没有人声。如果配乐是纯器乐，这是正常的；`
              + `如果你本意要有旁白/唱歌，那说明人声没进片 —— 检查那条轨的路径和起点。`)
          + (voices.length
            ? `\n注意：这版混了配乐，转写可能被器乐干扰。若你加了人声但这里几乎听不出字，`
              + `先把配乐音量降到 0.5 以下再听一次。`
            : '')};
    } catch (error) {
      const msg = String(error?.message || error).slice(0, 200);
      return {ok: false, code: 'CRAFT_LISTEN_FAILED',
        note: msg,
        forModel: `听不了：${msg}。如果只是纯器乐配乐，本来就没有人声可听，`
          + `这一项不算失败，继续看画面即可。`};
    }
  };
}


export function craftVram({cfg = {}} = {}) {
  return async function vram({action, needMiB = 0}) {
    let readGpuMemory = null;
    try { ({readGpuMemory} = await import('./vram.mjs')); } catch {             }


    let mem = null;
    if (readGpuMemory) { try { mem = readGpuMemory(); } catch { mem = null; } }
    if (action === 'release') {


      const freed = [];
      try {
        const {AsrService} = await import('./asr.mjs');
        const svc = new AsrService(cfg.asr || {});
        await svc.stop?.();
        freed.push('asr');
      } catch {             }
      return {ok: true, code: 'CRAFT_VRAM_RELEASED', note: `已请这些让出显存：${freed.join('、') || '（没有需要停的）'}`,
        forModel: `显存释放完成${freed.length ? '（停了：' + freed.join('、') + '）' : ''}。`
          + (mem ? `\n现在空闲 ${Math.round((mem.freeMiB || 0))} MiB / 共 ${Math.round((mem.totalMiB || 0))} MiB。` : '')};
    }
    if (!mem) {
      return {ok: false, code: 'CRAFT_VRAM_UNKNOWN',
        note: '读不到显存信息（可能没有 NVIDIA 显卡或驱动）',
        forModel: '这台机器读不到显存信息。避开重活（生图后端、语音识别）就行，画面代码渲染不吃显存。'};
    }
    const free = Math.round(mem.freeMiB || 0);
    const enough = !needMiB || free >= needMiB;
    return {ok: true, code: enough ? 'CRAFT_VRAM_OK' : 'CRAFT_VRAM_TIGHT',
      note: `空闲 ${free} / ${Math.round(mem.totalMiB || 0)} MiB`,
      forModel: `显存空闲 ${free} MiB（共 ${Math.round(mem.totalMiB || 0)} MiB）。`
        + (enough ? '够用。' : `你可能需要 ${needMiB} MiB，先 craft_vram action=release 让一让。`)};
  };
}