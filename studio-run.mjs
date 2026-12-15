


import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {BotStorage, openReadOnly} from './storage.mjs';
import {StudioStore} from './studio-store.mjs';
import {StudioApi} from './studio-api.mjs';
import {StudioWorker} from './studio-worker.mjs';
import {createStudioSteps} from './studio-steps.mjs';
import {createPublisher} from './studio-publisher.mjs';
import {createUploader} from './studio-upload.mjs';


import {createApiModel} from './deepseek.mjs';
import {createProviders, capabilities, capabilitySummary, extractFrames, resolveFfmpeg} from './studio-providers.mjs';

import {fallbackChain} from './fallback.mjs';


export const MIN_CRAFT_AUTONOMY_MINUTES = 30;


const promptForStructuredUse = () => {
  throw Error('STUDIO_PROMPT_NOT_AVAILABLE: 结构化输出不需要 buildPrompt；若被调用说明走错了路径');
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const arg = name => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const flag = name => process.argv.includes(`--${name}`);

function config() {


  const file = process.env.STUDIO_CONFIG || path.join(root, 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch {              }
  return cfg.performance?.studio || {};
}


function fullConfig() {
  const file = process.env.STUDIO_CONFIG || path.join(root, 'config.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; }
}


export function pickMusic(cfg = {}, plan = {}) {
  const studio = cfg.performance?.studio || cfg.studio || {};
  const project = studio.project || 'D:/vibe video/projects/01-campus-vibe';
  const candidates = [
    String(plan?.music || '').trim(),
    String(studio.music || '').trim(),
    String(studio.defaultMusic || '').trim(),
    'audio/story-score-v2.wav'
  ].filter(Boolean);
  for (const rel of candidates) {

    const abs = /^([a-zA-Z]:[\\/]|\/)/.test(rel) ? rel : `${project}/public/${rel}`;
    try { if (fs.statSync(abs).isFile()) return rel; } catch {                  }
  }
  return '';
}


function stalePremiseNote(feedback) {
  const carried = [feedback?.fix, ...(feedback?.reasons || [])].map(v => String(v || '')).join('\n');
  if (!/chrome/.test(carried)) return '';
  return '\n\n（系统核对：若你上面提到 `export const chrome = \'none\'` 不生效 —— 那个 bug '
    + '2026-11-06 15:20 已修好，**现在这个开关是生效的**（离线渲染反复验过）。'
    + '要关掉某一镜的模板页眉/页脚，就在那一镜的组件里写 `export const chrome = \'none\';`'
    + '（`\'off\'`/`false` 同效，必须是带 export 的模块顶层声明）；'
    + '每次 craft_render 的回报都会替你把盘上的声明读一遍，告诉你哪一镜还开着。'
    + '另外 2026-11-07 18:45 起，右上角**不再印分镜说明原句**，只印 `03 / 06` 的进度号。）';
}

function buildCraftTask(job) {
  const plan = job.plan || {};
  const scenes = (plan.scenes || []).map((s, i) =>
    `${i + 1}. [${s.start}s-${s.end}s] ${s.label}`).join('\n');
  const captions = (plan.captions || []).map(c =>
    `[${c.start}s-${c.end}s] ${c.text}`).join('\n');
  const feedback = (job.reviewNotes || []).slice(-1)[0];


  const ownerSpec = String(job.meta?.ownerSpec || '').trim();
  return [
    `片名：${job.title || '（未命名）'}`,
    `立意：${String(job.brief || job.idea || '').slice(0, 600)}`,
    ownerSpec ? `**主人的要求（必须满足，做不到就说清哪一条做不到）：**\n${ownerSpec}` : '',
    '',
    `分镜（共 ${(plan.scenes || []).length} 镜）：`,
    scenes,
    '',
    '字幕：',
    captions,
    '',


    feedback?.reasons?.length
      ? `上一轮你自己的意见（原话，照这个改）：\n`
        + feedback.reasons.slice(0, 5).map(r => '- ' + String(r).slice(0, 1500)).join('\n')
        + (feedback.reasons.length > 5 ? `\n（另有 ${feedback.reasons.length - 5} 条同类意见，按同样方向处理）` : '')
        + (feedback.fix ? `\n\n你上一轮给自己排的整改清单：\n${String(feedback.fix).slice(0, 1500)}` : '')
        + stalePremiseNote(feedback)
        + '\n'
      : '',
    '请把这条片的画面做出来。每一镜都自己写画面代码、渲出来、亲眼看，',
    '觉得不对就改，直到你认为可以了再 craft_verdict 收工。',
    '**分镜文字是说明，不是画面** —— 不要把说明文字当画面打到屏幕上。',
    '**没看过的画面等于没做。**',


    '改一小块（一行样式、一句话、一个坐标）就用 craft_patch_scene（find/replace），',
    '别为了改一句把整份组件重发一遍；不确定这一镜现在长什么样，先 craft_read_scene 读回来。',


    '**先把人声落定**：按稿子把念白逐句 craft_speak 录好（音色用配好的真人音色，',
    '别退回系统合成音），craft_listen 听一遍、确认字幕跟人声对得上，再去精修画面。',
    '收工档里没有改画面的工具 —— 人声没录完就进收工，这一轮等于白跑。'
  ].filter(Boolean).join('\n');
}

function buildProviders({cfg = config(), full = fullConfig(), workspace, onNote = null} = {}) {
  const note = typeof onNote === 'function' ? onNote
    : text => console.error(JSON.stringify({studio: 'note', text: String(text).slice(0, 200)}));


  const fallbacks = [];
  const onFallback = info => {
    fallbacks.push({...info, at: new Date().toISOString()});
    if (fallbacks.length > 20) fallbacks.shift();
    note(`制作链路切到备选模型：${info.model}（主模型失败：${info.after}）`);
  };


  const modelFor = () => {
    try {


      const settings = {...(full.llm || {}), type: 'agent2api'};
      const base = createApiModel({...full, llm: settings}, root, promptForStructuredUse);


      if (typeof base?.summarize !== 'function') return base;
      const chain = fallbackChain(full);
      if (!chain.length) return base;
      const summarize = async (args = {}) => {
        const first = await base.summarize(args);


        if (first?.ok || String(first?.reason || '') === 'MODEL_VISION_UNAVAILABLE') return first;
        const tried = [];
        for (const spec of chain) {
          if (!spec.model) continue;
          let alt = null;
          try {
            const s2 = {...(full.llm || {}), ...spec, type: 'agent2api'};
            alt = createApiModel({...full, llm: s2}, root, promptForStructuredUse);
          } catch (error) {
            tried.push({model: spec.model, ok: false, error: String(error?.message || error).slice(0, 120)});
            continue;
          }
          if (typeof alt?.summarize !== 'function') continue;
          try {

            const out = await alt.summarize({...args, model: spec.model});
            if (out?.ok) {
              onFallback?.({model: spec.model, after: String(first.reason || '').slice(0, 60)});
              return out;
            }
            tried.push({model: spec.model, ok: false, reason: String(out?.reason || '')});
          } catch (error) {
            tried.push({model: spec.model, ok: false, error: String(error?.message || error).slice(0, 120)});
          }
        }


        return {...first, tried};
      };
      return {...base, summarize, __fallbackChain: chain};
    } catch (error) {
      note(`模型入口不可用：${String(error?.message || error).slice(0, 120)}`);
      return null;
    }
  };
  const model = modelFor();


  const modelName = String(cfg.model || full.llm?.model || full.model || '');

  return createProviders({
    root, cfg, workspace, onNote: note,


    briefModel: model && typeof model.summarize === 'function' ? async ({job, feedback = null}) => {


      const ask = async (payload) => {
        let out = await model.summarize(payload);
        for (let i = 0; i < 4 && !out?.ok; i++) {


          if (!/EMPTY|INVALID|TRUNCATED|TIMEOUT|HTTP_5/.test(String(out?.reason || ''))) break;
          out = await model.summarize(payload);
        }
        return out;
      };


      const rewriting = !!(feedback?.reasons?.length);
      const idea = await ask({
        model: modelName,


        maxTokens: Number(cfg.briefMaxTokens) || (rewriting ? 16000 : 2400),
        schema: {
          type: 'object',
          properties: {brief: {type: 'string'}, title: {type: 'string'},
            tags: {type: 'array', items: {type: 'string'}}},
          required: ['brief', 'title', 'tags'], additionalProperties: false
        },
        input: `你在给自己做一期视频。这是你的念头："${String(job.idea || '').slice(0, 300)}"。\n`
          + (rewriting


            ? `上一轮你自己审稿时提了这些意见，这次要照着改：\n`
              + feedback.reasons.slice(0, 4).map((r, i) => `${i + 1}. ${String(r).slice(0, 120)}`).join('\n')
              + (feedback.reasons.length > 4 ? `（另有 ${feedback.reasons.length - 4} 条同类意见，按同样方向处理）\n` : '')


              + (feedback.fix ? `\n你自己排的整改清单：\n${String(feedback.fix).slice(0, 600)}\n` : '')
              + `\n（第 ${feedback.round || 1} 轮打回）\n`
              + `**重点是照着这些意见改这一期，不是另起一个新题目。**\n`
            : '')
          + `先想清楚：一句话立意 brief（你到底想说什么）、片名 title、标签 tags（2-6 个）。\n`
          + `**不要套模板**，不要说"XX系列第N期"这类空壳。只输出 JSON。`
      });
      if (!idea?.ok) {
        return {ok: false, code: idea?.reason || 'BRIEF_FAILED',
          detail: String(idea?.error || '').slice(0, 160)};
      }
      const head = idea.data || {};


      const pick = (obj, ...names) => {
        for (const n of names) {
          const v = obj?.[n];
          if (v !== undefined && v !== null && String(v).trim()) return v;
        }
        return '';
      };
      const briefText = pick(head, 'brief', '立意', '一句话立意');
      if (!String(briefText).trim()) {
        return {ok: false, code: 'BRIEF_EMPTY', detail: '模型没给出立意'};
      }

      const plan = await ask({
        model: modelName,


        maxTokens: Number(cfg.planMaxTokens) || (rewriting ? 8000 : 4000),
        schema: {
          type: 'object',
          properties: {
            scenes: {type: 'array', minItems: 3, maxItems: 6,
              items: {type: 'object', properties: {
              start: {type: 'number'}, end: {type: 'number'},
              label: {type: 'string'}, mood: {type: 'string'}},
            required: ['start', 'end', 'label'], additionalProperties: false}},


            captions: {type: 'array', minItems: 3, maxItems: 12,
              items: {type: 'object', properties: {
              start: {type: 'number'}, end: {type: 'number'}, text: {type: 'string'}},
            required: ['start', 'end', 'text'], additionalProperties: false}}
          },
          required: ['scenes', 'captions'], additionalProperties: false
        },
        input: `这期视频的立意是："${String(briefText).slice(0, 400)}"。\n`
          + (rewriting


            ? `上一轮你自己审稿时提的意见，这次要在分镜里解决：\n`
              + feedback.reasons.slice(0, 4).map((r, i) => `${i + 1}. ${String(r).slice(0, 120)}`).join('\n') + '\n'
              + (feedback.fix ? `你自己排的整改清单：\n${String(feedback.fix).slice(0, 600)}\n` : '')
              + `**这是同一期视频的修订，不是新一期。分镜数量与顺序尽量保持，改动只针对上面这些意见。**\n`
            : '')
          + (feedback?.changed ? `你自己说要改的地方：${String(feedback.changed).slice(0, 160)}\n` : '')
          + `请把它切成 3-6 个镜头 scenes：start/end（秒，从 0 开始、首尾相接）、label（一句话这镜头在做什么）、mood。\n`
          + `label 要写到"画面里具体有什么"的程度，别只写"讲原理"这种空话。\n`
          + `再写几句字幕 captions（start/end、text），和镜头对得上。\n`
          + `总时长控制在 20-40 秒。\n`


          + `**必须严格用下面这几个英文键名，不要用中文键名（不要写"分镜/字幕/画面"）：**\n`
          + `{"scenes":[{"start":0,"end":6,"label":"...","mood":"..."}],`
          + `"captions":[{"start":0,"end":3,"text":"..."}]}\n`
          + `只输出这个 JSON，不要解释、不要代码块围栏。`
      });


      const normalizePlan = (raw) => {
        if (!raw || typeof raw !== 'object') return {scenes: [], captions: []};
        const rawScenes = Array.isArray(raw.scenes) ? raw.scenes
          : (Array.isArray(raw['分镜']) ? raw['分镜'] : (Array.isArray(raw['镜头']) ? raw['镜头'] : []));
        const scenes = [];
        const inlineCaptions = [];
        for (const s of rawScenes) {
          if (!s || typeof s !== 'object') continue;
          const label = s.label ?? s['画面'] ?? s['说明'] ?? s['描述'] ?? '';
          const start = Number(s.start ?? s['开始'] ?? s['起始']);
          const end = Number(s.end ?? s['结束'] ?? s['终止']);
          if (!String(label).trim()) continue;
          scenes.push({start: Number.isFinite(start) ? start : 0,
            end: Number.isFinite(end) ? end : 0,
            label: String(label).slice(0, 300),
            mood: String(s.mood ?? s['情绪'] ?? s['氛围'] ?? '').slice(0, 60)});

          const text = s['字幕'] ?? s.text ?? s['台词'] ?? s.caption;
          if (String(text || '').trim()) {
            inlineCaptions.push({start: Number.isFinite(start) ? start : 0,
              end: Number.isFinite(end) ? end : 0, text: String(text).slice(0, 300)});
          }
        }
        const top = Array.isArray(raw.captions) ? raw.captions
          : (Array.isArray(raw['字幕']) ? raw['字幕'] : null);
        const captions = [];
        if (top) {
          for (const c of top) {
            if (!c || typeof c !== 'object') continue;
            const text = c.text ?? c['字幕'] ?? c['文本'] ?? '';
            if (!String(text).trim()) continue;
            const start = Number(c.start ?? c['开始']);
            const end = Number(c.end ?? c['结束']);
            captions.push({start: Number.isFinite(start) ? start : 0,
              end: Number.isFinite(end) ? end : 0, text: String(text).slice(0, 300)});
          }
        }

        return {scenes, captions: captions.length ? captions : inlineCaptions};
      };
      const normalized = plan?.ok ? normalizePlan(plan.data) : {scenes: [], captions: []};
      if (!plan?.ok || !normalized.scenes.length) {
        return {ok: false, code: plan?.reason || 'BRIEF_NO_SCENES',
          detail: String(plan?.error || '模型没给出可用的分镜（scenes 为空或全是无法解析的项）').slice(0, 160)};
      }
      const scenes = normalized.scenes;


      const captions = normalized.captions.filter(c =>
        c && String(c.text || '').trim() && Number.isFinite(Number(c.start)) && Number.isFinite(Number(c.end)));
      if (!captions.length) {
        return {ok: false, code: 'BRIEF_NO_CAPTIONS',
          detail: '模型只给了分镜、没给字幕（或字幕埋在无法识别的结构里）；'
            + '一部靠字幕讲清逻辑的片子缺字幕等于让渲染器自己编词'};
      }
      return {ok: true, brief: String(briefText).slice(0, 4000),
        title: String(head.title || head['片名'] || '').slice(0, 80),
        tags: (Array.isArray(head.tags) ? head.tags : (Array.isArray(head['标签']) ? head['标签'] : []))
          .map(t => String(t || '').trim()).filter(Boolean).slice(0, 10),
        plan: {scenes, captions,


          music: String(pickMusic(cfg, {music: job?.plan?.music}) || ''),
          duration: Number(scenes.at(-1)?.end) || 0, fps: 30, bpm: 96},
        usage: plan.usage || idea.usage || null, model: plan.model || modelName};
    } : null,


    reviewModel: model && typeof model.summarize === 'function' ? async ({job, frames: framePaths = [], brief, video = '', durationS = 0, videoBytes = 0, framesError = ''}) => {


      const reviewMaxTokens = Number(cfg.reviewMaxTokens) || 8000;


      const reviewSchema = {
        type: 'object',
        properties: {
          verdict: {type: 'string', enum: ['pass', 'revise', 'stop']},
          why: {type: 'string'}
        },
        required: ['verdict', 'why'], additionalProperties: false
      };


      const scenesAll = job.plan?.scenes || [];
      const captionsAll = job.plan?.captions || [];
      const sceneText = JSON.stringify(scenesAll.slice(0, 12));
      const captionText = JSON.stringify(captionsAll.slice(0, 12));
      const scenesClipped = sceneText.length > 6000 || scenesAll.length > 12;
      const captionsClipped = captionText.length > 6000 || captionsAll.length > 12;


      const clipNote = (scenesClipped || captionsClipped)
        ? `\n**注意：上面的内容因长度上限被截断了，不是稿子本身残缺**`
          + `（分镜${scenesClipped ? '有截断' : '完整'}、字幕${captionsClipped ? '有截断' : '完整'}）。`
          + `判断时请把这一点考虑进去，别把截断当成稿子的问题。\n`
        : '';


      const durationSec = Number(durationS) || Number(job.durationS) || 0;
      const byteCount = Number(videoBytes) || Number(job.videoBytes) || 0;
      const durationText = durationSec > 0 ? `，时长 ${durationSec.toFixed(1)} 秒` : '';
      const bytesText = byteCount > 0 ? `，${(byteCount / 1024 / 1024).toFixed(2)} MB` : '';


      const hasVideo = !!(video || job.videoPath);
      const frameLines = framePaths.length
        ? `附件里有 **${framePaths.length} 张从成片里抽出来的真实画面** —— 这是片子实际长什么样，`
          + `不是你想象中的样子。请就着这些画面判断：该出现的东西出现了没有、画面和字幕对不对得上、有没有空镜头或错位。\n`
        : `**这一轮没有抽到画面**（原因：${framesError || 'unknown'} —— 这是宿主抽帧环节的问题，`
          + `不是你片子的毛病，别据此说"缺素材"）。`
          + `你只能就着下面的分镜与字幕判断，并**在 why 里说明你这次没看到画面**。\n`;
      const reviewInput = `现在到你自己把关这一步了。\n`
        + (hasVideo
          ? `这一轮**已经渲出来了**：成片${durationText}${bytesText}，就在你面前。\n`
          : `这一轮**渲染没有产出成片**（宿主侧的问题），你只能就着稿子判断。\n`)
        + frameLines
        + `立意：${String(brief || job.idea || '').slice(0, 600)}\n`
        + `分镜（${scenesAll.length} 个，下面是全部）：${sceneText.slice(0, 6000)}\n`
        + `字幕（${captionsAll.length} 句，下面是全部）：${captionText.slice(0, 6000)}\n`
        + clipNote
        + `\n请判断这支片子：verdict 只能是 pass（可以拿去发）、revise（要改）、`
        + `stop（这期不做了）。为什么放在 why 里，用你自己的话，说清哪里没底或哪里必须改。\n`
        + `**判断依据优先用你看到的画面**，其次才是文字；两者对不上时以画面为准。\n`
        + `**不确定就 revise**，不要为了走完流程而 pass。`;
      const ask = () => model.summarize({
        model: modelName, maxTokens: reviewMaxTokens, schema: reviewSchema, input: reviewInput,


        images: framePaths.map(p => ({path: p}))
      });


      let out = await ask();
      for (let i = 0; i < 4 && !out?.ok; i++) {
        if (!/EMPTY|INVALID|TRUNCATED|TIMEOUT|HTTP_5/.test(String(out?.reason || ''))) break;
        out = await ask();
      }


      if (!out?.ok) return {verdict: 'waiting', note: 'review-model-failed',
        reason: String(out?.reason || ''), finishReason: String(out?.finishReason || ''),
        reasons: [String(out?.error || out?.reason || '审阅调用失败').slice(0, 120)]};
      const data = out.data || {};

      const verdict = ['pass', 'revise', 'stop'].includes(String(data.verdict)) ? String(data.verdict) : 'waiting';


      const why = String(data.why || '').trim();
      return {verdict,
        reasons: why ? why.split(/(?<=[。；;！!?？])\s*/).map(x => x.trim()).filter(Boolean).slice(0, 6) : [],
        changed: why.slice(0, 300),
        usage: out.usage || null, model: out.model || modelName};
    } : null,


    mediaLibrary: async ({limit = 6} = {}) => {
      const base = path.join(root, 'data', 'images');
      const items = [];
      try {
        for (const group of fs.readdirSync(base)) {
          if (!/^self|^generated/i.test(group)) continue;
          const dir = path.join(base, group);
          if (!fs.statSync(dir).isDirectory()) continue;
          for (const file of fs.readdirSync(dir)) {

            if (!/\.(png|jpe?g|webp)$/i.test(file) || /\.vision\./i.test(file)) continue;
            const fullPath = path.join(dir, file);
            if (fs.statSync(fullPath).size < 1024) continue;
            items.push({role: 'still', kind: 'image', path: fullPath,
              source: 'self_draw', basis: 'self_authored', license: 'own-work'});
            if (items.length >= limit) break;
          }
          if (items.length >= limit) break;
        }
      } catch {                         }
      return {items};
    },

    frames: async (videoPath, {dir, count}) => {
      const ffmpeg = await resolveFfmpeg({cfg});
      if (!ffmpeg) return [];
      return extractFrames(videoPath, {dir, count, ffmpeg});
    }
  });
}


export function imageSkill({jobId = '', log = null, port = 6103, tokenFile = null} = {}) {
  const tokenPath = tokenFile || path.join(root, 'data', 'chatgpt-image-token.txt');
  const readToken = () => {
    try { return fs.readFileSync(tokenPath, 'utf8').trim(); } catch { return ''; }
  };
  const call = async (route, body, timeoutMs) => {
    const token = readToken();
    if (!token) return {ok: false, error: 'IMAGE_SERVICE_TOKEN_MISSING'};
    try {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch {                       }
      if (!res.ok || !data) return {ok: false, error: String(data?.error || `IMAGE_HTTP_${res.status}`)};
      return {ok: true, ...data};
    } catch (error) {

      return {ok: false, error: `IMAGE_SERVICE_UNREACHABLE（${String(error?.message || error).slice(0, 80)}）`};
    }
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  return async function generateImage({prompt = ''} = {}) {
    const text = String(prompt || '').trim();
    if (!text) return {ok: false, error: 'IMAGE_PROMPT_EMPTY'};


    const made = await call('/client/image', {prompt: text, ratio: '16:9', client: jobId || 'studio'}, 150000);
    if (!made.ok || !made.job_id) return {ok: false, error: made.error || 'IMAGE_SUBMIT_FAILED'};
    log?.({type: 'image-submitted', jobId: made.job_id, prompt: text.slice(0, 120)});


    const deadline = Date.now() + 21 * 60 * 1000;
    for (;;) {
      const st = await call('/client/job', {id: made.job_id}, 20000);
      if (!st.ok) return {ok: false, error: st.error || 'IMAGE_STATUS_FAILED'};
      const done = ['completed', 'failed', 'cancelled', 'quota_exhausted', 'attention_required']
        .includes(String(st.status));
      if (done) {
        const file = (st.imagePaths || [])[0] || '';
        if (String(st.status) === 'completed' && file && fs.existsSync(file)) {
          log?.({type: 'image-ready', jobId: made.job_id, file});
          return {ok: true, path: file, jobId: made.job_id};
        }
        log?.({type: 'image-failed', jobId: made.job_id, status: st.status, stage: st.stage || ''});
        return {ok: false, error: `IMAGE_${String(st.status).toUpperCase()}`,
          detail: String(st.stage || '').slice(0, 160)};
      }
      if (Date.now() > deadline) {
        return {ok: false, error: 'IMAGE_STILL_DRAWING',
          detail: `还在画（${String(st.status)}），已等 21 分钟。先把这一镜用别的办法做，不要卡在这里。`};
      }
      await sleep(3000);
    }
  };
}

function open() {
  const cfg = config();


  const dbFile = process.env.STUDIO_DB || path.join(root, 'data', 'bot.sqlite3');
  const storage = new BotStorage(dbFile);
  const store = new StudioStore(storage.db, {});
  store.ensure();
  const workspace = path.resolve(cfg.workspace || path.join(root, 'runtime', 'studio'));
  fs.mkdirSync(workspace, {recursive: true});


  const note = text => console.error(JSON.stringify({studio: 'note', text: String(text).slice(0, 200)}));
  const providers = buildProviders({cfg, full: fullConfig(), workspace, onNote: note});


  const assetCtx = async () => {
    const studioCfg = cfg.performance?.studio || cfg;
    let db = null;
    try { db = openReadOnly(dbFile).db; } catch { db = null; }
    let queue = null;
    if (db && cfg.memory?.embedding?.enabled) {
      try {

        const [{EmbeddingQueue}, {EmbeddingClient}] = await Promise.all([
          import('./embedding-queue.mjs'), import('./embedding-client.mjs')
        ]);
        queue = new EmbeddingQueue({db, client: new EmbeddingClient(cfg), cfg});
      } catch { queue = null; }
    }
    return {db, queue, libraryRoot: studioCfg.libraryRoot || null};
  };


  const studioCfg = cfg.performance?.studio || cfg;
  const publishEnabled = studioCfg.publishEnabled === true;
  const uploader = createUploader({onNote: note});
  const readCookie = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(root, 'data', 'bili-session.json'), 'utf8'));
      return {cookie: String(raw.cookie || ''), mid: String(raw.mid || ''),
        uname: String(raw.uname || ''), savedAt: raw.savedAt || ''};
    } catch { return {cookie: '', mid: '', uname: '', savedAt: ''}; }
  };

  const publish = createPublisher({
    store, root,
    tid: Number(studioCfg.tid) || 0,
    session: async () => {
      const saved = readCookie();


      if (!saved.cookie) return {mid: '', uname: ''};
      try {
        const live = await uploader.whoami({cookie: saved.cookie});
        if (!live.loggedIn) return {mid: '', uname: '', expired: true};
        return {mid: live.mid, uname: live.uname, savedAt: saved.savedAt};
      } catch {

        return {mid: '', uname: '', unreachable: true};
      }
    },

    transfer: publishEnabled ? async ({job}) => {
      const saved = readCookie();
      return uploader.upload({cookie: saved.cookie, file: job.videoPath,
        coverPath: job.coverPath || null});
    } : null,

    submit: publishEnabled ? async ({job, uploaded}) => {
      const saved = readCookie();
      return uploader.submit({
        cookie: saved.cookie, csrf: uploaded?.csrf || '',
        filename: uploaded?.filename, cid: uploaded?.cid,
        title: job.title, desc: job.desc, tags: job.tags,
        tid: Number(studioCfg.tid) || 0, coverUrl: uploaded?.coverUrl || ''
      });
    } : null
  });


  const craftEnabled = studioCfg.craftEnabled === true;
  const craftForJob = async ({job, dir, store}) => {
    const [{createCraftSession}, {gatewayKey: readKey}, caps] = await Promise.all([
      import('./studio-craft-session.mjs'),
      import('./agent2api.mjs'),
      import('./capabilities.mjs')
    ]);


    const row = store?.get ? (store.get(job.id) || job) : job;
    let autonomyTask = null;
    try {
      const {Autonomy} = await import('./autonomy.mjs');
      const a = new Autonomy({root});


      const want = String(row?.autonomyTaskId || '');
      const cur = want && typeof a.byId === 'function' ? a.byId(want) : a.current();
      if (want && cur && String(cur.id || '') === want) autonomyTask = a.context(cur);
    } catch {                       }
    if (!autonomyTask) {


      return {ok: false, code: 'CRAFT_NOT_AUTHORIZED',
        reason: '这条作业没有有效的自主任务（可能没被批准，或授权已过期）。'
          + '先在面板上批准它，她才有开工的能力。'};
    }


    const leftMin = Number(autonomyTask?.expiresAt)
      ? Math.round((Number(autonomyTask.expiresAt) - Date.now()) / 60000) : null;
    if (leftMin !== null && leftMin < MIN_CRAFT_AUTONOMY_MINUTES) {
      return {ok: false, code: 'CRAFT_AUTONOMY_TOO_SHORT',
        reason: `自主授权只剩 ${leftMin} 分钟，撑不住这一趟创作`
          + `（实测要 18–42 分钟）。请在面板上续一次授权，她再开工 ——`
          + '半路到期会把这一趟整个白烧掉。'};
    }

    const session = createCraftSession({


      cfg: fullConfig(), studioCfg, root, workspace, job, jobDir: dir,

      asset: await assetCtx(),

      image: imageSkill({jobId: job.id,
        log: evt => { try { store.event(job.id, 'craft', evt); } catch {                 } }}),

      ledger: store,


      model: {gatewayKey: readKey},


      authorize: ({tool}) => {
        try {
          return caps.authorize({tool, autonomy: autonomyTask});
        } catch {

          return {ok: false, code: 'CRAFT_AUTH_UNKNOWN'};
        }
      },
      onEvent: evt => {


        try { store.event(job.id, 'craft', evt); } catch {                 }
      }
    });
    return await session.craft({
      task: buildCraftTask(job),


      maxSteps: Number(studioCfg.craftMaxSteps) || 45,
      maxTokens: Number(studioCfg.craftMaxTokens) || 12000
    });
  };

  const steps = createStudioSteps({root, workspace, cfg, deps: {

    brief: args => providers.brief(args),
    render: args => providers.render(args),
    draw: args => providers.cover(args),
    assets: args => providers.assets(args),

    needsAssets: args => providers.needsAssets(args),
    review: args => providers.review(args),
    publish: args => publish(args),


    craft: craftEnabled ? args => craftForJob(args) : null
  }});
  const worker = new StudioWorker({store, workspace, steps, limits: cfg.limits || {}});
  const api = new StudioApi({store});


  const detail = providers.available();


  return {storage, store, worker, api, workspace, cfg, dbFile, providers, assetCtx,
    capabilities: detail.caps, capabilitySummary: detail.summary};
}

async function once({chat = null, job = null} = {}) {
  const {storage, store, worker, workspace, capabilities: caps, capabilitySummary: capsSummary} = open();
  const lockFile = path.join(workspace, 'worker.lock');
  try {


    const out = await worker.tick({lockFile, onlyChat: chat, onlyJob: job});


    out.capabilities = capsSummary;
    const scoped = chat || job;
    if (scoped) {
      out.targets = store.list({limit: 200})
        .filter(j => (job ? String(j.id) === String(job) : String(j.ownerChat || '') === String(chat)))
        .map(j => ({id: j.id, state: j.state, paused: j.paused, ownerChat: j.ownerChat}));
      out.note = '范围已传入任务选择：本轮只可能推进 targets 里的作业。';
    }
    console.log(JSON.stringify({...out, workspace}, null, 1));
    return out;
  } finally {
    try { storage.db.close(); } catch {          }
  }
}


async function loop() {
  const {storage, worker, workspace, cfg} = open();
  const lockFile = path.join(workspace, 'worker.lock');
  const interval = Math.max(5000, Number(cfg.limits?.tickIntervalMs) || 15000);
  let stopping = false;

  let wake = null;
  let intervalTimer = null;
  const stop = () => {
    stopping = true;
    worker.stop();
    if (intervalTimer) clearTimeout(intervalTimer);
    wake?.();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);


  try {
    if (fs.existsSync(lockFile)) {
      const stale = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      fs.rmSync(lockFile, {force: true});
      console.error(JSON.stringify({studio: 'note',
        text: `启动时清理了残留的单飞锁（原持有者 pid=${stale?.pid ?? '未知'}）`}));
    }
  } catch {                  try { fs.rmSync(lockFile, {force: true}); } catch {          } }

  try {
    while (!stopping) {
      const out = await worker.tick({lockFile});
      console.log(JSON.stringify({at: new Date().toISOString(), ...out}));
      if (stopping) break;


      await new Promise(resolve => {
        wake = resolve;
        intervalTimer = setTimeout(() => { wake = null; resolve(); }, interval);
      });
      wake = null;
    }
  } finally {
    try { storage.db.close(); } catch {          }

    try { fs.rmSync(lockFile, {force: true}); } catch {           }
  }
}


export function releaseOwnLock(lockFile, {pid = process.pid, fsys = fs} = {}) {
  try {
    const held = JSON.parse(fsys.readFileSync(lockFile, 'utf8'));
    if (Number(held?.pid) !== Number(pid)) return false;
    fsys.rmSync(lockFile, {force: true});
    return true;
  } catch {                              return false; }
}


async function drain({job = null, maxRounds = 30, idleLimit = 2} = {}) {
  const {storage, store, worker, workspace} = open();
  const lockFile = path.join(workspace, 'worker.lock');
  const rounds = [];
  let idle = 0;
  try {
    for (let i = 0; i < Math.max(1, maxRounds); i++) {
      const out = await worker.tick({lockFile, onlyJob: job});
      const results = out.results || [];


      if (out.skipped === 'locked') {
        rounds.push({i, skipped: 'locked', holder: out.holder});
        break;
      }
      const moved = results.filter(r => r.result === 'moved').length;
      rounds.push({i, moved, results: results.map(r => ({id: r.id, result: r.result, note: r.note || ''}))});
      if (!results.length) break;


      const allWaiting = results.every(r => r.result === 'waiting');
      if (allWaiting) break;
      if (moved === 0) { idle++; if (idle >= idleLimit) break; } else idle = 0;
    }
    const final = job ? store.get(job) : null;
    const summary = {ok: true, mode: 'drain', job: job || null,
      finalState: final?.state || null, rounds: rounds.length, detail: rounds, workspace};
    console.log(JSON.stringify(summary, null, 1));
    return summary;
  } finally {
    try { storage.db.close(); } catch {          }


    releaseOwnLock(lockFile);
  }
}
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const run = flag('craft') ? craftJob({job: arg('job')})

    : flag('tag-library') ? tagLibrary({limit: Number(arg('limit')) || 12, source: arg('source') || ''})
      : flag('drain') ? drain({job: arg('job'), maxRounds: Number(arg('rounds')) || 30})
        : flag('loop') ? loop()
          : once({chat: arg('chat'), job: arg('job')});
  run.then(result => {


    if (flag('tag-library')) console.log(JSON.stringify(result));
  }).catch(error => {
    console.error(JSON.stringify({ok: false, error: String(error?.message || error)}));
    process.exitCode = 1;
  });
}


async function craftJob({job = ''} = {}) {
  const {storage, store, workspace, cfg, assetCtx} = open();
  const id = String(job || '').trim();
  if (!id) return {ok: false, code: 'CRAFT_JOB_REQUIRED'};
  const row = store.get(id);
  if (!row) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND', id};
  const studioCfg = cfg.performance?.studio || cfg;
  const dir = path.join(workspace, 'jobs', id);
  const {createCraftSession} = await import('./studio-craft-session.mjs');
  const {gatewayKey: readKey} = await import('./agent2api.mjs');
  const {authorize: authorizeTool} = await import('./capabilities.mjs');


  let autonomyTask = null;
  try {
    const {Autonomy} = await import('./autonomy.mjs');
    const a = new Autonomy({root});


    const want = String(row.autonomyTaskId || '');
    const cur = typeof a.byId === 'function' ? a.byId(want) : a.current();
    if (want && cur && String(cur.id || '') === want) autonomyTask = a.context(cur);
  } catch {                       }
  if (!autonomyTask) {

    return {ok: false, code: 'CRAFT_NOT_AUTHORIZED',
      reason: '这条作业没有有效的自主任务（可能没被批准，或授权已过期）。'
        + '先在面板上批准它，她才有开工的能力。'};
  }
  const session = createCraftSession({
    cfg, root, workspace, job: row, jobDir: dir,
    model: {gatewayKey: readKey},


    authorize: ({tool}) => {
      try {
        return authorizeTool({tool, autonomy: autonomyTask});
      } catch { return {ok: false, code: 'CRAFT_AUTH_UNKNOWN'}; }
    },
    onEvent: evt => { try { store.event(id, 'craft', evt); } catch {               } },

    asset: await assetCtx(),

    image: imageSkill({jobId: id,
      log: evt => { try { store.event(id, 'craft', evt); } catch {               } }}),

    ledger: store
  });
  const out = await session.craft({task: buildCraftTask(row),

    maxSteps: Number(studioCfg.craftMaxSteps) || 45,
    maxTokens: Number(studioCfg.craftMaxTokens) || 12000});

  store.event(id, 'crafted', {
    ok: !!out.ok, done: !!out.trustworthy && out.verdict?.verdict === 'pass',
    reason: out.reason, steps: (out.steps || []).length, modelsTried: out.modelsTried || [],

    verdict: out.verdict?.verdict || '', judged: !!out.verdict,
    wrapUp: out.wrapUp || null,
    missing: out.missing || [],
    trustworthy: !!out.trustworthy, scenes: (out.scenes || []).length, rendered: out.rendered || null
  });
  storage?.close?.();


  return {ok: !!out.ok, reason: out.reason || '',
    verdict: out.verdict || null, judged: !!out.verdict,
    trustworthy: !!out.trustworthy, wrapUp: out.wrapUp || null,
    modelsTried: out.modelsTried || [],
    code: out.verdict?.verdict || out.reason,
    steps: (out.steps || []).length, scenes: (out.scenes || []).length,
    missing: out.missing || [], rendered: out.rendered || null};
}


async function tagLibrary({limit = 12, source = ''} = {}) {
  const {storage, store, workspace, cfg, assetCtx} = open();
  const studioCfg = cfg.performance?.studio || cfg;
  const {createCraftSession, TAGGER_SYSTEM} = await import('./studio-craft-session.mjs');
  const {gatewayKey: readKey} = await import('./agent2api.mjs');
  const {DEFAULT_LIBRARY_ROOT, summary, untaggedItems} = await import('./asset-library.mjs');
  const libRoot = studioCfg.libraryRoot || DEFAULT_LIBRARY_ROOT;

  const sum = summary(libRoot);
  if (!sum.untagged) {
    storage?.close?.();
    return {ok: true, code: 'LIBRARY_ALL_TAGGED', total: sum.total, untagged: 0};
  }
  const todo = untaggedItems({root: libRoot, source: source || null, limit: Math.max(1, Math.min(8, limit))});
  const dir = path.join(workspace, 'library');
  fs.mkdirSync(dir, {recursive: true});

  const session = createCraftSession({
    cfg, root, workspace, jobDir: dir,
    job: {id: 'library', title: '素材库补标签', brief: '给还没有内容标签的图补标签'},
    model: {gatewayKey: readKey},


    authorize: ({tool}) => (tool === 'craft_frames'
      ? {ok: true}
      : {ok: false, code: 'CAPABILITY_NOT_GRANTED'}),


    tools: ['craft_frames'],


    system: TAGGER_SYSTEM,
    onEvent: evt => { try { store.event('library', 'tag', evt); } catch {                    } },
    asset: await assetCtx()
  });

  const task = [
    `这件事：给素材库里的图**补内容标签**。`,
    '',
    `库里共 ${sum.total} 张，其中 ${sum.untagged} 张还没有内容标签 ——`,
    '抽帧和表情包的原始记录里没有画面描述，所以它们只有"来自哪儿"，没有"画的是什么"。',
    '',
    `这一步先看这批（${todo.length} 张）：`,
    ...todo.map((x, i) => `${i + 1}. ${x.file}  ${String(x.from || '').slice(0, 70)}`),
    '',
    '做法：',
    '1. 先 `craft_frames action=untagged` 把那几张图拿来看（图会真的发给你）；',
    '2. 逐张看，用 `craft_frames action=tag` 给每张补 1~3 个标签（file 填路径，tags 填你看到的）；',
    '3. 一次补几张就够，补完**直接停下**（不要再调别的工具收尾，这次没有别的工具给你）。',
    '',
    '**标签错了比没标签更坏** —— 它会把你下次带到不对的图上。看不准就别标。',
    '词表外的词也能填，我会照收并告诉你它是表外的。',
    '你**没有**渲片、生图、投稿的能力，这次也不需要那些。'
  ].join('\n');

  const out = await session.craft({task,
    maxSteps: Number(studioCfg.tagMaxSteps) || 12,
    maxTokens: Number(studioCfg.craftMaxTokens) || 12000});
  const after = summary(libRoot);
  storage?.close?.();
  return {ok: !!out.ok, code: out.verdict?.verdict || out.reason,
    steps: (out.steps || []).length, before: sum.untagged, after: after.untagged,
    tagged: sum.untagged - after.untagged, verdict: out.verdict?.verdict || ''};
}

export {once, loop, drain, craftJob, tagLibrary, config, buildProviders, fullConfig,

  buildCraftTask};
