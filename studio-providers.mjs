


import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';


import {bundledFfmpeg, pathFfmpeg} from './ffmpeg.mjs';
import {
  inspectProject, prepareWorkspace, renderComposition, editJsonFrom, removeJobDir,
  DEFAULT_PROJECT, DEFAULT_COMPOSITION, COVER_COMPOSITION
} from './studio-remotion.mjs';


const run = (file, args, opts = {}) => promisify(execFile)(file, args, {windowsHide: true, ...opts});


const SOURCE_BASIS = {
  gallery_own: 'self_authored',
  self_draw: 'self_authored',
  self_sing: 'self_authored',
  self_render: 'self_authored',
  builtin_music: 'license_clear',
  bili_frame: 'unknown'
};


export function capabilities({cfg = {}, root = process.cwd()} = {}) {
  const studio = cfg.performance?.studio || cfg;
  const projectDir = studio.project || DEFAULT_PROJECT;
  const project = inspectProject(projectDir);


  const configured = String(studio.ffmpeg || '');


  const ffmpegCandidates = [configured, ...bundledFfmpeg(), ...pathFfmpeg()].filter(Boolean);
  const ffmpegHit = [...new Set(ffmpegCandidates)].find(candidate => {
    try { return fs.existsSync(candidate); } catch { return false; }
  }) || '';
  const out = {
    framework: {ok: true, note: '状态机/账本/worker 与 provider 是否齐备无关'},
    brief: {ok: false, kind: 'injected', note: '由 bridge 用她的真实上下文生成'},
    assets: {ok: false, kind: 'injected', note: '图库/生图/音频由调用方注入'},
    render: {ok: project.exists && project.src && project.nodeModules && project.remotionCli,
      kind: 'remotion', projectDir, missing: project.missing,
      compositions: project.compositions, chrome: project.chrome,
      note: '真实 Remotion 组合；产物与缓存在作业目录（D 盘），原项目只读'},
    review: {ok: false, kind: 'injected', note: '抽帧+音频理解，由她判断'},
    cover: {ok: project.exists && project.compositions.includes(COVER_COMPOSITION),
      kind: 'remotion', composition: COVER_COMPOSITION},
    ffmpeg: {ok: !!ffmpegHit, path: ffmpegHit,

      source: ffmpegHit && ffmpegHit === configured ? 'configured' : ffmpegHit ? 'auto' : '',
      note: ffmpegHit ? '' : '没找到可用的 ffmpeg；抽帧与流校验需要它'}
  };
  return out;
}


export async function resolveFfmpeg({cfg = {}, probeDir = null} = {}) {
  const studio = cfg.performance?.studio || cfg;

  const {probeFfmpeg} = await import('./ffmpeg.mjs');
  const dir = probeDir || path.join(os.tmpdir(), 'studio-ffmpeg-probe');
  fs.mkdirSync(dir, {recursive: true});
  const configured = String(studio.ffmpeg || '');
  const candidates = [configured, ...bundledFfmpeg(), ...pathFfmpeg()].filter(Boolean);
  try {
    return await probeFfmpeg({candidates: [...new Set(candidates)], exec: run,
      probeFile: path.join(dir, `probe-${Date.now()}.jpg`)});
  } catch {
    return null;
  }
}


export async function cropCoverToTen({file, cfg = {}, run: exec = run, fsys = fs,
  resolve = resolveFfmpeg} = {}) {
  if (!file || !fsys.existsSync(file)) return {ok: false, code: 'COVER_MISSING'};
  const ffmpeg = await resolve({cfg});
  if (!ffmpeg) return {ok: false, code: 'COVER_NO_FFMPEG'};
  const dir = path.dirname(file);
  const wide = path.join(dir, 'cover-16x9.png');
  const out = path.join(dir, 'cover-16x10.png');


  const vf = 'crop=trunc(ih*16/10/2)*2:ih:(iw-ow)/2:0';
  try {
    await exec(ffmpeg, ['-v', 'error', '-y', '-i', file, '-vf', vf, out], {timeoutMs: 60000});
  } catch (error) {
    return {ok: false, code: 'COVER_CROP_FAILED',
      detail: String(error?.message || error).slice(0, 200)};
  }
  if (!fsys.existsSync(out)) return {ok: false, code: 'COVER_CROP_EMPTY'};
  const bytes = fsys.statSync(out).size;
  if (!bytes) return {ok: false, code: 'COVER_CROP_EMPTY'};
  try {
    if (fsys.existsSync(wide)) fsys.rmSync(wide);
    fsys.copyFileSync(file, wide);
  } catch {                  }
  return {ok: true, path: out, wide, bytes,
    note: `封面按 16:10 交（${bytes} 字节，16:9 原图留在 cover-16x9.png）`};
}


export function capabilitySummary(caps) {
  const missing = Object.entries(caps)
    .filter(([key, value]) => key !== 'framework' && value && typeof value === 'object' && 'ok' in value && !value.ok)
    .map(([key]) => key);
  const ready = Object.entries(caps)
    .filter(([key, value]) => key !== 'framework' && value && typeof value === 'object' && value.ok === true)
    .map(([key]) => key);
  return {
    frameworkUsable: !!caps.framework?.ok,
    canProduce: missing.length === 0,
    ready, missing,
    note: missing.length
      ? `框架可用，但还缺 ${missing.join('、')}：这些环节会停在原地而不是假装做完`
      : '五路 provider 齐备，可以真的制作'
  };
}


export function createProviders({
  root = process.cwd(), cfg = {}, workspace = null,

  briefModel = null,
  mediaLibrary = null,
  imageGeneration = null,
  audio = null,
  reviewModel = null,
  frames = null,
  onNote = null
} = {}) {
  const studio = cfg.performance?.studio || cfg;
  const projectDir = studio.project || DEFAULT_PROJECT;
  const note = text => { try { onNote?.(text); } catch {                 } };


  const render = async ({job, dir}) => {
    const remotionDir = path.join(dir, 'remotion');


    const plan = job.plan || {};
    const built = editJsonFrom({
      version: `job-${String(job.id).slice(0, 8)}`,
      title: job.title || job.meta?.proposedTitle || '',
      brief: job.brief || '',
      scenes: plan.scenes || [],
      captions: plan.captions || [],
      music: plan.music || '',


      audio: plan.audio || [],
      duration: plan.duration || null,
      fps: plan.fps || 30,
      bpm: plan.bpm || 96
    });
    if (!built.ok) {
      return {result: 'waiting', code: built.code,
        note: '简报里还没有分镜（scenes），不能渲染一条空白片子'};
    }


    const st = built.stats || {counts: {}, blank: 0, total: 0};
    note(`画面元素：${Object.entries(st.counts).map(([k, v]) => `${k}×${v}`).join('、') || '（无）'}` +
      (st.blank ? `；${st.blank} 镜降级为大字` : ''));
    const prep = await prepareWorkspace({jobRemotionDir: remotionDir, projectDir,
      editJson: built.edit, onNote: note});
    if (!prep.ok) return {result: 'waiting', code: prep.code, missing: prep.missing,
      note: `Remotion 环境不齐：缺 ${(prep.missing || []).join('、')}`};

    const out = path.join(dir, 'final.mp4');


    const outputScale = Number(studio.outputScale) > 0 ? Number(studio.outputScale) : 1;
    const r = await renderComposition({jobRemotionDir: remotionDir,
      composition: studio.composition || DEFAULT_COMPOSITION, output: out,
      scale: outputScale, crf: Number(studio.crf) || 19,
      timeoutMs: (studio.limits?.heavyTimeoutMs) || 1800000, onLog: null});
    if (!r.ok) return {result: 'failed', code: r.code, error: r.detail || '',
      elapsedMs: r.elapsedMs};
    return {result: 'ok', path: out, elapsedMs: r.elapsedMs,
      remotionDir, editVersion: built.edit.version};
  };


  const cover = async ({job, dir}) => {
    const remotionDir = path.join(dir, 'remotion');
    if (!fs.existsSync(path.join(remotionDir, 'src', 'index.ts'))) {
      return {result: 'waiting', code: 'COVER_NEEDS_RENDER_FIRST',
        note: '封面复用成片的那套源码，要先渲染过一次'};
    }
    const out = path.join(dir, 'cover.png');
    const r = await renderComposition({jobRemotionDir: remotionDir,
      composition: COVER_COMPOSITION, output: out, timeoutMs: 300000});
    if (!r.ok) return {result: 'failed', code: r.code, error: r.detail || ''};
    const ten = await cropCoverToTen({file: out, cfg});
    if (!ten.ok) {
      return {result: 'ok', path: out, bytes: r.bytes,
        note: `封面还是 16:9（${ten.code}）：稿件照投，平台会按比例裁`};
    }
    return {result: 'ok', path: ten.path, bytes: ten.bytes, note: ten.note};
  };


  const assets = async ({job, dir}) => {
    const collected = [];
    const missing = [];
    const brief = String(job.brief || job.idea || '');

    if (typeof imageGeneration === 'function') {
      try {
        const made = await imageGeneration({job, dir, brief});
        for (const item of (made?.images || [])) {
          if (!item?.path || !fs.existsSync(item.path)) { missing.push('generated-image-missing'); continue; }
          collected.push({role: item.role || 'still', kind: 'image', path: item.path,
            source: 'self_draw', basis: SOURCE_BASIS.self_draw, license: 'own-work'});
        }
      } catch (error) {
        note(`生图这一路失败：${String(error?.message || error).slice(0, 120)}`);
        missing.push('image-generation-failed');
      }
    } else missing.push('image-generation');

    if (typeof mediaLibrary === 'function') {
      try {
        const found = await mediaLibrary({job, dir, brief, limit: 6});
        for (const item of (found?.items || [])) {
          if (!item?.path || !fs.existsSync(item.path)) { missing.push('gallery-item-missing'); continue; }


          collected.push({role: item.role || 'broll', kind: item.kind || 'image', path: item.path,
            source: item.source || 'gallery_own',
            basis: item.basis || SOURCE_BASIS[item.source] || 'unknown',
            license: item.license || '', consentRef: item.consentRef || ''});
        }
      } catch (error) {
        note(`图库这一路失败：${String(error?.message || error).slice(0, 120)}`);
        missing.push('gallery-failed');
      }
    } else missing.push('gallery');

    if (typeof audio === 'function') {
      try {
        const picked = await audio({job, dir, brief});
        for (const item of (picked?.tracks || [])) {
          if (!item?.path || !fs.existsSync(item.path)) { missing.push('audio-missing'); continue; }
          collected.push({role: 'music', kind: 'audio', path: item.path,
            source: item.source || 'builtin_music',
            basis: item.basis || SOURCE_BASIS.builtin_music,
            license: item.license || 'bundled'});
        }
      } catch (error) {
        note(`音频这一路失败：${String(error?.message || error).slice(0, 120)}`);
        missing.push('audio-failed');
      }
    } else missing.push('audio');

    if (!collected.length) {
      return {result: 'waiting', note: 'asset-provider-missing', assets: [],
        missing, detail: `没有任何来源给出可用素材（缺：${missing.join('、')}）`};
    }
    return {result: 'ok', assets: collected, missing};
  };


  const review = async ({job, dir, assets: jobAssets = [], video = '', durationS = 0, videoBytes = 0} = {}) => {
    if (typeof reviewModel !== 'function') {
      return {verdict: 'waiting', note: 'review-model-missing',
        reasons: ['还没有接上审阅用的模型，无法判断']};
    }
    const stills = jobAssets.filter(a => ['image', 'cover'].includes(a.kind)).map(a => a.path);


    const videoPath = String(video || job.videoPath || '');
    let framePaths = [];
    let framesError = '';
    if (!videoPath) {
      framesError = 'no-video-path';
    } else if (!fs.existsSync(videoPath)) {
      framesError = 'video-file-missing';
    } else if (typeof frames !== 'function') {
      framesError = 'frames-provider-missing';
    } else {
      try {
        framePaths = await frames(videoPath, {dir: path.join(dir, 'frames'), count: 6});
        if (!framePaths.length) framesError = 'frames-empty';
      } catch (error) {
        framesError = String(error?.message || error).slice(0, 120);
        note(`抽帧失败：${framesError}`);
      }
    }

    const allFrames = [...new Set([...framePaths, ...stills])];
    const audioPaths = jobAssets.filter(a => a.kind === 'audio').map(a => a.path);
    const verdict = await reviewModel({job, dir, stills, frames: allFrames, audio: audioPaths,
      video: videoPath, durationS: Number(durationS) || Number(job.durationS) || 0,
      videoBytes: Number(videoBytes) || Number(job.videoBytes) || 0,
      framesError,
      brief: job.brief || job.idea || ''});


    return verdict || {verdict: 'waiting', note: 'review-returned-nothing'};
  };


  const brief = async ({job, store, feedback = null}) => {
    if (typeof briefModel !== 'function') return {result: 'waiting', note: 'brief-model-missing'};
    try {

      const out = await briefModel({job, store, feedback});
      if (!out?.ok) return {result: 'waiting', code: out?.code || 'BRIEF_FAILED',
        note: out?.detail || '简报没写出来'};


      const tags = (Array.isArray(out.tags) ? out.tags : [])
        .map(t => String(t || '').trim()).filter(Boolean).slice(0, 10);
      return {result: 'ok', brief: out.brief, title: out.title || '', plan: out.plan || null,
        ...(tags.length ? {tags} : {}),
        usage: out.usage || null, model: out.model || ''};
    } catch (error) {
      return {result: 'failed', code: 'BRIEF_FAILED', error: String(error?.message || error).slice(0, 300)};
    }
  };

  return {assets, render, cover, review, brief,


    needsAssets: () => false,


    available: () => {
      const caps = capabilities({cfg, root});
      const injected = {
        brief: {ok: typeof briefModel === 'function', kind: 'model',
          note: typeof briefModel === 'function' ? '' : '没有可用的模型来写简报'},
        assets: {ok: typeof imageGeneration === 'function' || typeof mediaLibrary === 'function'
          || typeof audio === 'function',
        kind: 'sources',
        note: (typeof imageGeneration === 'function' || typeof mediaLibrary === 'function'
          || typeof audio === 'function') ? '' : '没有接上生图/图库/音频任何一路'},
        review: {ok: typeof reviewModel === 'function', kind: 'model',
          note: typeof reviewModel === 'function' ? '' : '没有可用的模型来审阅'}
      };
      Object.assign(caps, injected);
      return {caps, summary: capabilitySummary(caps)};
    },
    cleanup: removeJobDir};
}


export async function extractFrames(videoPath, {dir, count = 6, ffmpeg = 'ffmpeg',
  timeoutMs = 120000, maxWidth = 0} = {}) {
  if (!fs.existsSync(videoPath)) return [];
  fs.mkdirSync(dir, {recursive: true});

  let duration = 0;
  try {
    const {stdout} = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'csv=p=0', videoPath], {timeout: 30000});
    duration = Number(String(stdout).trim()) || 0;
  } catch {                   }
  const picks = [];
  const n = Math.max(1, Math.min(12, Number(count) || 6));
  const scale = frameScaleArgs(maxWidth);
  for (let i = 0; i < n; i++) {
    const at = duration > 0 ? (duration * (i + 0.5)) / n : i * 2;
    const file = path.join(dir, `frame-${String(i).padStart(2, '0')}.jpg`);
    try {
      await run(ffmpeg, ['-y', '-v', 'error', '-ss', at.toFixed(3), '-i', videoPath,
        '-frames:v', '1', ...scale, '-q:v', '3', file], {timeout: timeoutMs});
      if (fs.existsSync(file) && fs.statSync(file).size > 0) picks.push(file);
    } catch {                         }
  }
  return picks;
}


export function frameScaleArgs(maxWidth) {
  const w = Number(maxWidth) || 0;
  if (!(w > 0)) return [];

  return ['-vf', `scale=${Math.round(w)}:-2`];
}

export {SOURCE_BASIS};
