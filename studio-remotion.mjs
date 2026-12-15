


import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile, execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {annotateScenes, visualStats} from './studio-visuals.mjs';


const run = (file, args, opts = {}) => promisify(execFile)(file, args, {windowsHide: true, ...opts});
const here = path.dirname(fileURLToPath(import.meta.url));


export const RENDERER_DIR = path.join(here, 'studio-renderer');

const RENDERER_OVERLAY = ['Root.tsx', 'StudioFilm.tsx', 'StudioTheme.tsx', 'VisualPrims.tsx'];


export function writeSceneRegistry({registryFile, scenesDir, sceneCount = 0}) {
  const lines = [
    '/* 由 studio 生成，请勿手改。她写的画面组件在这里被接进渲染器。 */',
    "import type React from 'react';"
  ];
  const entries = [];
  for (let i = 1; i <= sceneCount; i++) {
    const file = path.join(scenesDir, `Scene${i}.tsx`);
    if (!fs.existsSync(file)) continue;


    lines.push(`import Scene${i}, * as Scene${i}Mod from './scenes/Scene${i}';`);
    entries.push(`  ${i}: withChrome(Scene${i}, Scene${i}Mod.chrome)`);
  }


  if (entries.length) {
    lines.push('/** 把组件自己声明的 `export const chrome` 挂到组件对象上（模板只认这个属性）。 */',
      'const withChrome = (component: React.FC<any>, chrome: unknown): React.FC<any> => {',
      "  if (chrome) (component as unknown as {chrome?: unknown}).chrome = chrome;",
      '  return component;',
      '};', '');
  }
  lines.push('export const sceneRegistry: Record<number, React.FC<any>> = {');
  lines.push(entries.length ? entries.join(',\n') : '');
  lines.push('};', '');
  fs.mkdirSync(path.dirname(registryFile), {recursive: true});
  fs.writeFileSync(registryFile, lines.join('\n'), 'utf8');
  return {ok: true, count: entries.length, file: registryFile};
}


export const DEFAULT_PROJECT = 'D:/vibe video/projects/01-campus-vibe';


const COPY_ENTRIES = ['src', 'package.json', 'tsconfig.json', 'remotion.config.ts'];


export const DEFAULT_COMPOSITION = 'FirstUpload';
export const COVER_COMPOSITION = 'Cover';


export function removeJobDir(dir) {
  const abs = path.resolve(String(dir));
  const files = 0;
  let removed = 0;
  let links = 0;


  const dirs = [];
  const walk = target => {
    let entries;
    try { entries = fs.readdirSync(target, {withFileTypes: true}); } catch { return; }
    for (const entry of entries) {
      const full = path.join(target, entry.name);


      let link = entry.isSymbolicLink();
      if (!link) {
        try { link = fs.lstatSync(full).isSymbolicLink(); } catch {            }
      }
      if (link) {

        try { fs.rmdirSync(full); removed++; links++; } catch {          }
        continue;
      }
      if (entry.isDirectory()) { dirs.push(full); walk(full); continue; }
      try { fs.rmSync(full, {force: true}); removed++; } catch {          }
    }
  };
  walk(abs);

  for (const target of dirs.sort((a, b) => b.length - a.length)) {
    try { fs.rmdirSync(target); removed++; } catch {          }
  }
  let rootRemoved = false;
  try { fs.rmdirSync(abs); rootRemoved = true; } catch {                 }
  return {ok: rootRemoved, removed, links, files};
}


export function inspectProject(projectDir = DEFAULT_PROJECT) {
  const dir = path.resolve(projectDir);
  const out = {dir, exists: false, src: false, nodeModules: false,
    remotionCli: false, chrome: null, compositions: [], missing: []};
  try {
    out.exists = fs.statSync(dir).isDirectory();
  } catch {          }
  if (!out.exists) { out.missing.push('project'); return out; }

  out.src = fs.existsSync(path.join(dir, 'src', 'index.ts'));
  if (!out.src) out.missing.push('src/index.ts');
  out.nodeModules = fs.existsSync(path.join(dir, 'node_modules', 'remotion'));
  if (!out.nodeModules) out.missing.push('node_modules/remotion');
  out.remotionCli = fs.existsSync(path.join(dir, 'node_modules', '.bin', 'remotion.cmd'))
    || fs.existsSync(path.join(dir, 'node_modules', '.bin', 'remotion'));
  if (!out.remotionCli) out.missing.push('node_modules/.bin/remotion');


  for (const candidate of ['C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.CHROME_PATH].filter(Boolean)) {
    if (fs.existsSync(candidate)) { out.chrome = candidate; break; }
  }
  if (!out.chrome) out.missing.push('chrome');


  try {
    const root = fs.readFileSync(path.join(dir, 'src', 'Root.tsx'), 'utf8');
    out.compositions = [...root.matchAll(/<Composition\s+id="([^"]+)"/g)].map(m => m[1]);
  } catch {              }
  return out;
}


export async function prepareWorkspace({jobRemotionDir, projectDir = DEFAULT_PROJECT,
  editJson = null, scenesDir = null, onNote = null} = {}) {
  const src = path.resolve(projectDir);
  const dst = path.resolve(jobRemotionDir);
  const info = inspectProject(src);
  if (!info.exists) return {ok: false, code: 'REMOTION_PROJECT_MISSING', dir: src};
  if (!info.src) return {ok: false, code: 'REMOTION_SRC_MISSING', missing: info.missing};

  fs.mkdirSync(dst, {recursive: true});

  for (const entry of COPY_ENTRIES) {
    const from = path.join(src, entry);
    if (!fs.existsSync(from)) continue;
    const to = path.join(dst, entry);
    fs.cpSync(from, to, {recursive: true, force: true});
  }

  let wroteEdit = false;
  if (editJson) {
    fs.mkdirSync(path.join(dst, 'src'), {recursive: true});
    fs.writeFileSync(path.join(dst, 'src', 'edit.json'), JSON.stringify(editJson, null, 2));
    wroteEdit = true;
  }


  let overlaid = 0;
  if (!fs.existsSync(path.join(RENDERER_DIR, 'Root.tsx'))) {
    return {ok: false, code: 'RENDERER_TEMPLATE_MISSING', dir: RENDERER_DIR};
  }
  for (const name of RENDERER_OVERLAY) {
    const from = path.join(RENDERER_DIR, name);
    if (!fs.existsSync(from)) continue;
    fs.copyFileSync(from, path.join(dst, 'src', name));
    overlaid++;
  }

  const indexSrc = path.join(RENDERER_DIR, 'index.ts');
  if (fs.existsSync(indexSrc)) {
    fs.copyFileSync(indexSrc, path.join(dst, 'src', 'index.ts'));
    overlaid++;
  }


  let sceneCount = 0;
  if (scenesDir && fs.existsSync(scenesDir)) {
    const srcScenes = path.join(dst, 'src', 'scenes');
    fs.mkdirSync(srcScenes, {recursive: true});
    for (const name of fs.readdirSync(scenesDir)) {
      if (!/\.tsx$/.test(name)) continue;
      fs.copyFileSync(path.join(scenesDir, name), path.join(srcScenes, name));
      sceneCount++;
    }
  }
  const reg = writeSceneRegistry({registryFile: path.join(dst, 'src', 'sceneRegistry.ts'),
    scenesDir: path.join(dst, 'src', 'scenes'),
    sceneCount: Number(editJson?.scenes?.length) || 0});
  onNote?.(sceneCount ? `用上她写的 ${reg.count} 个画面组件` : '她还没写画面组件，这次用引擎自带原语');

  const linkPath = path.join(dst, 'node_modules');
  const linkTarget = path.join(src, 'node_modules');
  let linked = 'kept';
  if (!fs.existsSync(linkPath)) {
    if (!info.nodeModules) return {ok: false, code: 'REMOTION_DEPS_MISSING', missing: info.missing};
    const made = makeJunction(linkPath, linkTarget);
    if (!made.ok) {

      onNote?.(`无法创建依赖链接（${made.error}），将回退为复制（更慢、占空间）`);
      fs.cpSync(linkTarget, linkPath, {recursive: true, force: true});
      linked = 'copied';
    } else {
      linked = 'junction';
    }
  }

  const srcPublic = path.join(src, 'public');
  if (fs.existsSync(srcPublic)) {
    fs.cpSync(srcPublic, path.join(dst, 'public'), {recursive: true, force: true});
  }
  return {ok: true, dir: dst, linked, wroteEdit, overlaid, sceneCount, compositions: info.compositions,
    chrome: info.chrome, remotionCli: info.remotionCli, missing: info.missing};
}


function makeJunction(link, target) {
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `New-Item -ItemType Junction -Path '${link.replace(/'/g, "''")}' -Target '${target.replace(/'/g, "''")}' -ErrorAction Stop | Out-Null`
    ], {stdio: 'pipe', timeout: 30000, windowsHide: true});
    return {ok: fs.existsSync(link)};
  } catch (error) {
    return {ok: false, error: String(error?.message || error).slice(0, 200)};
  }
}


export function errorDetailOf(raw, { limit = 800 } = {}) {
  const text = String(raw || '').replace(/\u001b\[[0-9;]*m/g, '').replace(/\r/g, '');
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return '';


  const looksLikeError = l => /(\bError\b|status code|Could not find|Cannot find|ENOENT|EACCES|failed|Failed|not found|is not defined|SyntaxError|TypeError)/.test(l);
  const at = lines.findIndex(looksLikeError);
  if (at < 0) return lines.join('\n').slice(0, limit);
  return lines.slice(at, at + 3).join('\n').slice(0, limit);
}


export async function renderComposition({jobRemotionDir, composition = DEFAULT_COMPOSITION,
  output, scale = null, crf = null, ffmpegPath = null, timeoutMs = 30 * 60 * 1000,
  frame = null, onLog = null} = {}) {
  const dir = path.resolve(jobRemotionDir);
  const cli = path.join(dir, 'node_modules', '.bin', 'remotion.cmd');
  const cliFallback = path.join(dir, 'node_modules', '.bin', 'remotion');
  const binary = fs.existsSync(cli) ? cli : (fs.existsSync(cliFallback) ? cliFallback : null);
  if (!binary) return {ok: false, code: 'REMOTION_CLI_MISSING', looked: [cli, cliFallback]};
  if (!fs.existsSync(path.join(dir, 'src', 'index.ts'))) {
    return {ok: false, code: 'REMOTION_SRC_MISSING'};
  }
  const args = ['render', 'src/index.ts', composition, output];


  const outAbs = path.resolve(String(output || ''));


  const isStill = /\.(png|jpe?g)$/i.test(String(outAbs));
  if (isStill) {
    args[0] = 'still';
    args.push(`--frame=${Number.isFinite(Number(frame)) ? Math.max(0, Math.round(Number(frame))) : 0}`);
  }

  args[3] = outAbs;

  if (scale) args.push(`--scale=${scale}`);
  if (crf && !isStill) args.push(`--crf=${crf}`);
  args.push(`--concurrency=${Math.max(1, Number(process.env.STUDIO_RENDER_CONCURRENCY) || 3)}`);
  if (ffmpegPath) args.push(`--ffmpeg-executable=${ffmpegPath}`);

  const started = Date.now();
  try {


    const isCmd = /\.cmd$/i.test(binary);
    const file = isCmd ? (process.env.ComSpec || 'cmd.exe') : binary;
    const finalArgs = isCmd ? ['/d', '/s', '/c', binary, ...args] : args;
    const {stdout, stderr} = await run(file, finalArgs, {cwd: dir, timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024, shell: false, windowsHide: true,
      env: {...process.env, REMOTION_DISABLE_TELEMETRY: '1'}});
    const elapsedMs = Date.now() - started;
    onLog?.(String(stdout || '').slice(-2000));
    if (!fs.existsSync(outAbs)) {
      return {ok: false, code: 'REMOTION_NO_OUTPUT', elapsedMs,
        detail: errorDetailOf(stderr || stdout, {limit: 500})};
    }
    return {ok: true, output: outAbs, elapsedMs, bytes: fs.statSync(outAbs).size};
  } catch (error) {
    const elapsedMs = Date.now() - started;

    const detail = errorDetailOf(error?.stderr || error?.stdout || error?.message || error, {limit: 800});
    const timedOut = error?.killed || error?.signal === 'SIGTERM';
    return {ok: false, code: timedOut ? 'REMOTION_TIMEOUT' : 'REMOTION_RENDER_FAILED',
      elapsedMs, detail, signalling: error?.signal || null};
  }
}


export function editJsonFrom({scenes = [], captions = [], music = '', audio = null, duration = null,
  fps = 30, bpm = 96, version = 'studio', title = '', brief = ''} = {}) {
  const cleanScenes = (Array.isArray(scenes) ? scenes : [])
    .map(s => ({start: Number(s?.start), end: Number(s?.end), label: String(s?.label || '').slice(0, 60),
      mood: String(s?.mood || 'plain')}))
    .filter(s => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start);
  if (!cleanScenes.length) return {ok: false, code: 'EDIT_SCENES_EMPTY'};
  const last = cleanScenes[cleanScenes.length - 1];

  const annotated = annotateScenes(cleanScenes);
  return {ok: true, stats: visualStats(annotated), edit: {
    version: String(version).slice(0, 40),
    title: String(title || '').slice(0, 40),
    brief: String(brief || '').slice(0, 200),
    duration: Number(duration) || last.end,
    fps: Number(fps) || 30,
    bpm: Number(bpm) || 96,


    music: String(music || '').trim(),


    audio: (Array.isArray(audio) ? audio : [])
      .map(t => ({
        path: String(t?.path || '').trim().replace(/\\/g, '/'),
        from: Math.max(0, Number(t?.from) || 0),
        volume: Number.isFinite(Number(t?.volume)) ? Math.max(0, Math.min(4, Number(t.volume))) : 1,
        loop: t?.loop === true,
        kind: String(t?.kind || 'music').slice(0, 20)
      }))
      .filter(t => t.path && !path.isAbsolute(t.path) && !/^[a-zA-Z]:/.test(t.path)),
    scenes: annotated,
    captions: (Array.isArray(captions) ? captions : [])
      .map(c => ({start: Number(c?.start), end: Number(c?.end), text: String(c?.text || '').slice(0, 120)}))
      .filter(c => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && c.text)
  }};
}
