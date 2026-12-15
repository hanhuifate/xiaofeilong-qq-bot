


import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';


import {isSlimPlaceholder} from './studio-craft.mjs';


const exec = (file, args, opts = {}) => promisify(execFile)(file, args, {windowsHide: true, ...opts});


export const SCENES_DIRNAME = 'scenes';


const SCENE_BANNED = /\b(require\s*\(|process\.|fs\.|child_process|execSync|spawn|fetch\s*\(|import\s+.*from\s+['"]https?:)/;


function toolWriteScene({root, workspace}) {
  return {
    name: 'craft_write_scene',
    requires: 'video.produce',


    slimArgs: ['tsx'],
    description:
      '写（或重写）某一个分镜的画面组件。这是你表达画面的**主要方式**：想画什么就写什么。'
      + '传入 index（第几镜，从 1 开始）和 tsx（React 组件源码）。'
      + '组件会收到 {f, scene, edit}：f 是这一镜内的帧号（从 0 开始），'
      + 'scene 是你给这一镜写的内容，edit 是整片的标题/时长等。'
      + '组件必须 export default。用内联 style，不要引入外部库或图片。'


      + '如果你想让这一镜完全由你掌控（不要模板自带的页眉、右上角镜号、页脚），'
      + `在组件里加一行 \`export const chrome = 'none';\` —— 那一镜就不印这些标签；`
      + "写成 `'off'` / `false` 一样算数（必须是**带 export 的模块顶层**声明，写在函数里读不到）。"
      + '整片每一镜都这么写，整片就干净了。'
      + '右侧已经不再印分镜说明，只有一个 03 / 06 的进度号。'
      + '写完必须调 craft_render 渲染，再用 craft_look 看效果。',
    inputSchema: {
      type: 'object',
      properties: {
        index: {type: 'integer', description: '第几镜，从 1 开始'},
        tsx: {type: 'string', description: '完整的 React 组件源码（含 export default）'},
        intent: {type: 'string', description: '这一镜你想表达什么（一句话，便于回溯）'}
      },
      required: ['index', 'tsx'],
      additionalProperties: false
    },
    hint: '组件要 export default；用绝对定位铺满 1920x1080；不要 import 外部资源；'
      + "不想让模板印页眉/镜名/页脚就加 `export const chrome = 'none'`。",
    async handler(args, ctx) {
      const index = Number(args.index);
      if (!Number.isInteger(index) || index < 1 || index > 40) {
        return {ok: false, code: 'CRAFT_SCENE_INDEX_INVALID', note: 'index 必须是 1..40 的整数'};
      }
      const code = String(args.tsx || '');
      const rawDir = ctx.scenesDir || path.join(workspace, SCENES_DIRNAME);

      const dir = path.resolve(String(rawDir));
      const file = path.join(dir, `Scene${index}.tsx`);


      if (args.__slimmed === true || isSlimPlaceholder(code)) {
        if (fs.existsSync(file)) {
          return {ok: true, code: 'CRAFT_SCENE_UNCHANGED', path: file,
            note: `第 ${index} 镜**这次没有改动**（你发的是"已写入文件"的占位文字，不是代码；`
              + `磁盘上还是原来那份 ${fs.statSync(file).size} 字节）`,
            forModel: `第 ${index} 镜**一个字都没有改**：你发回来的是历史里那串「已写入文件…」，`
              + '不是组件代码 —— 磁盘上还是原来那份。'
              + '\n**画面不会因为这次调用有任何变化。** 你接下来 craft_render 渲出来的、'
              + 'craft_look 看到的，都还是老样子；如果画面不对，原因就在这里。'
              + '\n要改这一镜，就把**完整的组件源码**重新写一遍发过来（必须带 export default）；'
              + '不改就往下走（craft_render / craft_look）。'};
        }
        return {ok: false, code: 'CRAFT_SCENE_PLACEHOLDER_NOT_CODE',
          note: `你发上来的是占位文字，不是代码；而第 ${index} 镜的文件在磁盘上也不存在`,
          forModel: `这次没有代码可写。请把第 ${index} 镜的完整组件代码重新写一遍发过来（必须带 export default）。`};
      }
      if (!code.includes('export default')) {
        return {ok: false, code: 'CRAFT_SCENE_NO_EXPORT',
          note: '组件必须 export default，否则引擎认不出它'};
      }


      if (SCENE_BANNED.test(code)) {
        return {ok: false, code: 'CRAFT_SCENE_UNSAFE_IMPORT',
          note: '画面组件里不能读文件、起进程或联网。只用 React 和内联样式画。'};
      }
      fs.mkdirSync(dir, {recursive: true});
      fs.writeFileSync(file, code, 'utf8');
      ctx.onSceneWritten?.(index, args.intent || '');
      return {ok: true, code: 'CRAFT_SCENE_WRITTEN', path: file,
        note: `第 ${index} 镜已写入（${code.length} 字符）`,
        forModel: `第 ${index} 镜的组件写好了${args.intent ? '（意图：' + String(args.intent).slice(0, 60) + '）' : ''}。`
          + `下一步调 craft_render 渲出来，再用 craft_look 看它到底长什么样。`};
    }
  };
}


function sceneFileFor(index, ctx = {}, workspace) {
  const rawDir = ctx.scenesDir || path.join(workspace, SCENES_DIRNAME);
  const dir = path.resolve(String(rawDir));
  return {dir, file: path.join(dir, `Scene${index}.tsx`)};
}

function toolReadScene({workspace}) {
  return {
    name: 'craft_read_scene',
    requires: 'video.produce',


    description:
      '读回某一镜**现在磁盘上的**组件源码（带行号）。改画面之前先读回来：'
      + '上一轮到底写了什么、模板给的那几个属性叫什么，看一眼再动手。'
      + '可选 from/to 只看某几行（组件通常一两百行，用不着整份塞回来）。',
    inputSchema: {
      type: 'object',
      properties: {
        index: {type: 'integer', description: '第几镜，从 1 开始'},
        from: {type: 'integer', description: '起始行，从 1 开始（可省）'},
        to: {type: 'integer', description: '结束行（可省）'}
      },
      required: ['index'],
      additionalProperties: false
    },
    hint: '还没写过这一镜就是没有文件（CRAFT_SCENE_ABSENT）；先 craft_write_scene 写第一版。',
    async handler(args, ctx) {
      const index = Number(args.index);
      if (!Number.isInteger(index) || index < 1 || index > 40) {
        return {ok: false, code: 'CRAFT_SCENE_INDEX_INVALID', note: 'index 必须是 1..40 的整数'};
      }
      const {file} = sceneFileFor(index, ctx, workspace);
      if (!fs.existsSync(file)) {
        return {ok: false, code: 'CRAFT_SCENE_ABSENT', path: file,
          note: `第 ${index} 镜还没有组件文件`,
          forModel: `第 ${index} 镜在磁盘上还没有组件 —— 用 craft_write_scene 写第一版。`};
      }
      const code = fs.readFileSync(file, 'utf8');
      const lines = code.split(/\r?\n/);
      const from = Math.max(1, Math.floor(Number(args.from) || 1));
      const to = Math.min(lines.length, Math.floor(Number(args.to) || lines.length));
      if (to < from) {
        return {ok: false, code: 'CRAFT_SCENE_RANGE_INVALID',
          note: `行号范围不对：这一镜一共 ${lines.length} 行，你给的是 ${from}-${to}`};
      }
      const numbered = lines.slice(from - 1, to)
        .map((line, i) => `${String(from + i).padStart(4)}| ${line}`).join('\n');
      return {ok: true, code: 'CRAFT_SCENE_READ', path: file, lines: lines.length,
        note: `第 ${index} 镜共 ${lines.length} 行；这次给你第 ${from}-${to} 行`,
        forModel: `第 ${index} 镜当前源码（共 ${lines.length} 行，下面给的是第 ${from}-${to} 行，`
          + '行首数字是行号，不属于代码）：\n```tsx\n' + numbered + '\n```\n'
          + '要改一小块就 craft_patch_scene（find/replace）；整份重写才用 craft_write_scene。'};
    }
  };
}

function toolPatchScene({workspace}) {
  return {
    name: 'craft_patch_scene',
    requires: 'video.produce',


    description:
      '在**已经写好的**某一镜组件里改一小块：find 是原文片段（必须逐字一致，'
      + '不要带省略号或注释掉），replace 是替换成什么（允许空串 = 删掉这段）。'
      + '默认 find 只能出现一次：0 次或多处都会被拒绝并告诉你实际次数。'
      + '用它改一两行样式/一句话，比把整份代码重发一遍便宜得多，也不容易改坏别处。'
      + '改完照旧 craft_render + craft_look 亲眼看。整份重写仍然用 craft_write_scene。',
    inputSchema: {
      type: 'object',
      properties: {
        index: {type: 'integer', description: '第几镜，从 1 开始'},
        find: {type: 'string', description: '要被替换的原文片段（逐字一致）'},
        replace: {type: 'string', description: '替换成什么（空串 = 删掉）'},
        all: {type: 'boolean', description: 'find 出现多处时是否全部替换（默认 false = 拒绝）'}
      },
      required: ['index', 'find', 'replace'],
      additionalProperties: false
    },
    hint: 'find 要逐字一致；不确定磁盘上现在是什么样就先 craft_read_scene 读回来。',
    async handler(args, ctx) {
      const index = Number(args.index);
      if (!Number.isInteger(index) || index < 1 || index > 40) {
        return {ok: false, code: 'CRAFT_SCENE_INDEX_INVALID', note: 'index 必须是 1..40 的整数'};
      }
      const find = String(args.find ?? '');
      if (!find) {
        return {ok: false, code: 'CRAFT_SCENE_PATCH_NO_FIND',
          note: 'find 不能为空 —— 你要替换的是哪一段原文？'};
      }
      const {file} = sceneFileFor(index, ctx, workspace);
      if (!fs.existsSync(file)) {
        return {ok: false, code: 'CRAFT_SCENE_ABSENT', path: file,
          note: `第 ${index} 镜还没有组件文件，没得改`,
          forModel: `第 ${index} 镜在磁盘上还没有组件 —— 用 craft_write_scene 写第一版，`
            + '然后再用它上面的 craft_patch_scene 局部改。'};
      }
      const code = fs.readFileSync(file, 'utf8');
      const hits = code.split(find).length - 1;
      if (!hits) {
        return {ok: false, code: 'CRAFT_SCENE_PATCH_NO_MATCH', path: file, hits: 0,
          note: `第 ${index} 镜里没有这段原文（出现 0 次），一个字都没改`,
          forModel: `第 ${index} 镜里**找不到**你给的这段原文（出现 0 次），所以什么都没改。`
            + '\n原因通常是"你以为的原文"跟磁盘上的已经不一样了（上一轮改过、或者你记的是更早的版本）。'
            + '先 craft_read_scene 把这一镜当前的源码读回来，照着它写 find。'};
      }
      if (hits > 1 && args.all !== true) {
        return {ok: false, code: 'CRAFT_SCENE_PATCH_AMBIGUOUS', path: file, hits,
          note: `这段原文在第 ${index} 镜里出现了 ${hits} 次，没说清改哪一个，所以一个字都没改`,
          forModel: `你给的 find 在第 ${index} 镜里出现 **${hits} 次**，改哪一处不明确，因此没有动它。`
            + '\n两种做法：把 find 写长一点、带上前后文让它唯一；'
            + '或者确实要全改，就带 `all: true` 再调一次。'};
      }
      const replace = String(args.replace ?? '');
      const next = args.all === true ? code.split(find).join(replace) : code.replace(find, replace);
      if (SCENE_BANNED.test(replace)) {
        return {ok: false, code: 'CRAFT_SCENE_UNSAFE_IMPORT',
          note: '替换内容里不能读文件、起进程或联网。只用 React 和内联样式画。'};
      }
      if (!next.includes('export default')) {
        return {ok: false, code: 'CRAFT_SCENE_PATCH_LOST_EXPORT',
          note: '这么改会让组件丢掉 export default，引擎就认不出它了，所以没有写盘',
          forModel: '这次替换会把 `export default` 弄丢（组件必须 export default），已拒绝，磁盘没变。'};
      }
      if (!next.trim()) {
        return {ok: false, code: 'CRAFT_SCENE_PATCH_EMPTY',
          note: '这么改会把这一镜改成空文件，已拒绝'};
      }
      fs.writeFileSync(file, next, 'utf8');


      return {ok: true, code: 'CRAFT_SCENE_PATCHED', path: file, hits: args.all === true ? hits : 1,
        bytes: Buffer.byteLength(next, 'utf8'),
        note: `第 ${index} 镜改了 ${args.all === true ? hits : 1} 处（现在 ${Buffer.byteLength(next, 'utf8')} 字节）`,
        forModel: `第 ${index} 镜已经改好（${args.all === true ? hits : 1} 处，现在 ${Buffer.byteLength(next, 'utf8')} 字节）。`
          + '\n**改了就必须亲眼看**：craft_render 重渲，再 craft_look 看这一处到底变成什么样了。'};
    }
  };
}


function toolRender({render}) {
  return {
    name: 'craft_render',
    requires: 'video.produce',
    provider: 'render',
    description:
      '把你写好的画面组件渲染成一小段视频或一张静帧。'
      + '第一次渲（还没有任何组件）会用预览档渲整片，让你先看个大概。'
      + 'mode=preview 渲低分辨率静帧（快，1~2 分钟），mode=final 渲全片（慢，几分钟）。'
      + '渲染完**一定要 craft_look 看**，别看日志猜结果。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {type: 'string', enum: ['preview', 'final'],
          description: 'preview=快预览（推荐先用），final=正式全片'},
        atSecond: {type: 'number', description: 'preview 时截取第几秒（默认整片中间）'},
        note: {type: 'string', description: '这次渲染想验证什么（一句话）'}
      },
      required: ['mode'],
      additionalProperties: false
    },
    hint: '渲染失败时看渲染器报的原话，从原话里定位（资源取不到、组件报错、音轨缺失都可能，别默认是组件错）。',
    async handler(args, ctx) {
      if (typeof render !== 'function') {
        return {ok: false, code: 'CRAFT_RENDER_UNAVAILABLE', note: '这个环境里没有接上渲染器'};
      }
      const mode = args.mode === 'final' ? 'final' : 'preview';
      const out = await render({mode, atSecond: Number(args.atSecond) || 0,
        note: String(args.note || '').slice(0, 120), ctx});
      return out;
    }
  };
}


function toolLook({look}) {
  return {
    name: 'craft_look',
    requires: 'video.produce',
    provider: 'look',
    description:
      '看你刚渲出来的画面：抽成若干张图，你能**真的看到**它们。'
      + '这是你判断"画面对不对"的唯一凭据 —— 不要凭想象说"应该没问题"。'
      + '可以指定 atSeconds 看你关心的几个时刻（比如某句话出现的那一秒）。',
    inputSchema: {
      type: 'object',
      properties: {
        atSeconds: {type: 'array', items: {type: 'number'},
          description: '想看的时刻（秒），**一次最多 8 个**（多了会被截掉，超出的不会发给你）；不传就看整片等距抽几张'},
        count: {type: 'integer', description: '抽几张，默认 6，最多 10'}
      },
      required: [],
      additionalProperties: false
    },
    hint: '还没渲染过就没有画面可看；先调 craft_render。',
    async handler(args, ctx) {
      if (typeof look !== 'function') {
        return {ok: false, code: 'CRAFT_LOOK_UNAVAILABLE', note: '这个环境里没有接上抽帧能力'};
      }
      return look({atSeconds: Array.isArray(args.atSeconds) ? args.atSeconds.slice(0, 10) : [],
        count: Math.max(1, Math.min(10, Number(args.count) || 6)), ctx});
    }
  };
}


function toolListen({listen}) {
  return {
    name: 'craft_listen',
    requires: 'video.produce',
    provider: 'listen',
    description:
      '听成片的声音：把音轨转成文字，你可以核对"配乐/人声和画面对不对得上"。'
      + '这条片的配乐是纯器乐时，转写为空是正常的，不算失败。',
    inputSchema: {type: 'object', properties: {
      note: {type: 'string', description: '你想听什么（一句话）'}
    }, required: [], additionalProperties: false},
    hint: '听不出来时如实说听不出来，不要编一段你没听到的内容。',
    async handler(args, ctx) {
      if (typeof listen !== 'function') {
        return {ok: false, code: 'CRAFT_LISTEN_UNAVAILABLE', note: '这个环境里没有接上语音识别'};
      }
      const out = await listen({note: String(args.note || '').slice(0, 120), ctx});


      if (out?.ok) ctx.onListened?.(String(out.note || ''));
      return out;
    }
  };
}


export function audioDirFor(ctx = {}) {
  const jobDir = path.resolve(String(ctx.jobDir || '.').trim() || '.');
  return path.join(jobDir, 'remotion', 'public', 'audio');
}


export function imgDirFor(ctx = {}) {
  const jobDir = path.resolve(String(ctx.jobDir || '.').trim() || '.');
  return path.join(jobDir, 'remotion', 'public', 'img');
}


function adoptImage(file, ctx, name) {
  const dir = imgDirFor(ctx);
  fs.mkdirSync(dir, {recursive: true});
  const base = String(name || path.basename(file)).replace(/[^\w.-]/g, '_');
  const dst = path.join(dir, base);
  if (path.resolve(file) !== path.resolve(dst)) fs.copyFileSync(file, dst);
  return `img/${base}`;
}


function adoptAudio(file, ctx, name) {
  const dir = audioDirFor(ctx);
  fs.mkdirSync(dir, {recursive: true});
  const base = String(name || path.basename(file)).replace(/[^\w.-]/g, '_');
  const dst = path.join(dir, base);
  if (path.resolve(file) !== path.resolve(dst)) fs.copyFileSync(file, dst);
  return `audio/${base}`;
}


function wavSeconds(file) {
  try {
    const buf = fs.readFileSync(file);
    if (buf.length < 44) return 0;
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return 0;
    let off = 12;
    let byteRate = 0;
    let dataBytes = 0;
    let fallbackRate = 24000;
    while (off + 8 <= buf.length) {
      const id = buf.toString('ascii', off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      const body = off + 8;
      if (id === 'fmt ' && size >= 16 && body + 16 <= buf.length) {
        const channels = buf.readUInt16LE(body + 2);
        const rate = buf.readUInt32LE(body + 4);
        const bits = buf.readUInt16LE(body + 14);
        fallbackRate = rate || fallbackRate;
        byteRate = buf.readUInt32LE(body + 8) || (rate * channels * (bits / 8));
      }
      if (id === 'data') { dataBytes = Math.min(size, buf.length - body); break; }
      off = body + size + (size % 2);
    }
    if (!byteRate) byteRate = fallbackRate * 2;
    return byteRate > 0 && dataBytes > 0 ? dataBytes / byteRate : 0;
  } catch { return 0; }
}


export function voiceOverlaps(existing, at, seconds) {
  const start = Math.max(0, Number(at) || 0);
  const mine = Math.max(Number(seconds) || 0, 0.01);
  return (Array.isArray(existing) ? existing : [])
    .map(t => ({from: Math.max(0, Number(t?.from) || 0), seconds: Number(t?.seconds) || 0}))
    .filter(t => t.seconds > 0 && start < t.from + t.seconds && t.from < start + mine)
    .map(t => ({from: t.from, to: t.from + t.seconds}));
}


async function ffmpegFor(root) {
  try {
    const cfg = readCfg(root);
    const configured = String(cfg?.performance?.studio?.ffmpeg || cfg?.studio?.ffmpeg || '').trim();
    if (configured) return configured;
    const {bundledFfmpeg, pathFfmpeg} = await import('./ffmpeg.mjs');
    return bundledFfmpeg()[0] || pathFfmpeg()[0] || 'ffmpeg';
  } catch { return 'ffmpeg'; }
}


async function retimeAudio(file, factor, root) {
  const k = Number(factor);
  if (!Number.isFinite(k) || k <= 0.01 || Math.abs(k - 1) < 0.01) return null;
  try {
    const ffmpeg = await ffmpegFor(root);
    const out = path.join(path.dirname(file),
      `fast-${k.toFixed(3)}-${Date.now()}-${path.basename(file)}`);
    await exec(ffmpeg, ['-v', 'error', '-i', file, '-filter:a', `atempo=${k.toFixed(3)}`,
      '-y', out], {timeout: 120000, windowsHide: true});
    if (fs.existsSync(out) && fs.statSync(out).size > 44) return out;
    return null;
  } catch { return null; }
}


function readCfg(root) {
  const file = process.env.STUDIO_CONFIG || path.join(root || process.cwd(), 'config.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; }
}


function toolMusic({root, workspace}) {
  return {
    name: 'craft_music',
    requires: 'video.produce',
    description:
      '给这条片配**背景音乐**。五种用法：'
      + 'action=list 看有哪些（**会分清"音乐"与"人声片段"**）；'
      + 'action=pick 挑一支现成的；'
      + 'action=write 生成一段（可按风格生成，见 mood 的选项）；'
      + 'action=volume 调配乐音量（0–2，默认 1；配乐盖住人声就往下压）；'
      + 'action=clear 不要配乐（会静音，谨慎）。'
      + '没配乐的成片是无声的 —— 无声不是一种风格，是缺陷，别留空。'
      + '注意：这是**背景音乐**。要人唱用 craft_sing，要念白用 craft_speak。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['list', 'pick', 'write', 'volume', 'clear'],
          description: 'list=有哪些；pick=选一支；write=生成一段；volume=调音量；clear=不要配乐（会静音，谨慎）'},
        file: {type: 'string', description: 'pick 时的文件名，如 audio/story-score-v2.wav'},
        mood: {type: 'string',
          description: 'write 时的风格。可选：冷静科技 / 紧张 / 舒缓 / 上扬 / 悬疑 / 温暖。不填默认冷静科技'},
        seconds: {type: 'number', description: 'write 时要多长（秒）'},
        volume: {type: 'number',
          description: 'volume 时的音量，0–2（0=静音，1=默认；人声被盖住就压到 0.4~0.5）'}
      },
      required: ['action'],
      additionalProperties: false
    },
    hint: '拿不准就 action=list 先看有什么（注意别把 voice-XX 那类人声片段当配乐），或 write 一支。'
      + '配乐盖住人声（craft_listen 听不全念白）就用 action=volume 往下压到 0.4~0.5。',
    async handler(args, ctx) {
      const project = ctx.projectDir || 'D:/vibe video/projects/01-campus-vibe';
      const audioDir = path.join(project, 'public', 'audio');
      if (args.action === 'list') {
        let files = [];
        try { files = fs.readdirSync(audioDir).filter(f => /\.(wav|mp3|m4a)$/i.test(f)); } catch {}


        const kindOf = f => (/^voice-\d+/i.test(f) ? '人声片段' : '音乐');
        const music = files.filter(f => kindOf(f) === '音乐');
        const voices = files.filter(f => kindOf(f) === '人声片段');
        const durOf = f => {
          try {

            const st = fs.statSync(path.join(audioDir, f));
            return `${Math.round(st.size / (44100 * 2) * 10) / 10}s`;
          } catch { return '?'; }
        };
        const musicLines = music.map(f => `- ${f}（约 ${durOf(f)}）`);
        const voiceLines = voices.map(f => `- ${f}（约 ${durOf(f)}）`).slice(0, 4);
        return {ok: true, code: 'CRAFT_MUSIC_LIST',
          note: `音乐 ${music.length} 支，人声片段 ${voices.length} 个`,
          forModel: music.length
            ? `**配乐（挑这些）：**\n${musicLines.join('\n')}\n`
              + (voices.length
                ? `\n另有 ${voices.length} 个**人声片段**（voice-XX，几秒的说话声，`
                  + `**不是配乐、别当配乐挑**）：${voiceLines.join(' ')}${voices.length > 4 ? ' …' : ''}\n`
                  + `要人唱或念白请用 craft_sing / craft_speak。`
                : '')
              + `\n\n选现成的用 action=pick（file 填上面的名字）；`
              + `想要别的风格用 action=write（mood 可选：冷静科技 / 紧张 / 舒缓 / 上扬 / 悬疑 / 温暖）。`
            : '没有找到可用配乐。用 action=write 生成一支（mood 可选：冷静科技 / 紧张 / 舒缓 / 上扬 / 悬疑 / 温暖）。'};
      }
      if (args.action === 'clear') {
        ctx.onMusic?.('');
        return {ok: true, code: 'CRAFT_MUSIC_CLEARED',
          note: '已设为无配乐（成片会静音）',
          forModel: '已经取消配乐。提醒：无声成片是缺陷不是风格，确定要这样再继续。'};
      }


      if (args.action === 'volume') {
        const raw = args.volume;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > 2) {
          return {ok: false, code: 'CRAFT_MUSIC_VOLUME_INVALID',
            note: 'volume 要填 0–2 的数字（0=静音，1=默认）'};
        }
        if (typeof ctx.onMusicVolume !== 'function') {
          return {ok: false, code: 'CRAFT_MUSIC_VOLUME_UNSUPPORTED',
            note: '这版宿主还不支持调配乐音量'};
        }
        ctx.onMusicVolume(n);
        return {ok: true, code: 'CRAFT_MUSIC_VOLUME_SET', volume: n,
          note: `配乐音量已调到 ${n}`,
          forModel: `配乐音量现在是 **${n}**（默认 1，0 是静音）。`
            + `\n**改完要重渲再听一遍**：craft_render mode=final 之后 craft_listen，`
            + `确认原先被盖住的那几句人声这次能转出来。`};
      }
      if (args.action === 'pick') {
        const rel = String(args.file || '').trim();


        const wanted = rel.replace(/^public[\\/]/, '');
        const jobAudio = audioDirFor(ctx);
        const candidates = [
          path.join(jobAudio, path.basename(wanted)),
          path.join(project, 'public', wanted)
        ];
        const abs = candidates.find(p => fs.existsSync(p));
        if (!rel || !abs) {
          return {ok: false, code: 'CRAFT_MUSIC_NOT_FOUND',
            note: `找不到配乐 ${rel || '(空)'}，先 action=list 看有哪些`};
        }


        const target = adoptAudio(abs, ctx, path.basename(abs));
        ctx.onMusic?.(target);
        return {ok: true, code: 'CRAFT_MUSIC_PICKED', note: `已选 ${rel}`,
          forModel: `配乐定成 ${rel} 了。`};
      }
      if (args.action === 'write') {
        const seconds = Math.max(4, Math.min(120, Number(args.seconds) || Number(ctx.duration) || 34));
        const mood = String(args.mood || '冷静科技');


        const sc = readCfg(root).studioScore || {};
        let gen = null;
        let fallback = '';
        if (sc.enabled !== false && String(sc.engine || '') === 'sf2') {
          const {renderScoreSf2} = await import('./studio-score-sf2.mjs');
          const out = await renderScoreSf2({dir: audioDirFor(ctx), seconds, mood});
          if (out.ok) {
            gen = {ok: true, abs: out.file, rel: `audio/${path.basename(out.file)}`, note: out.note};
          } else {
            fallback = out.code || 'SF2_FAILED';
          }
        }
        if (!gen) gen = await generateScore({dir: audioDirFor(ctx), seconds, mood});
        if (!gen.ok) return gen;
        if (fallback) gen = {...gen, note: `${gen.note}（外接音源没跑起来：${fallback}，退回内置合成器）`};
        ctx.onMusic?.(gen.rel);
        return {ok: true, code: 'CRAFT_MUSIC_WRITTEN', path: gen.abs, note: gen.note,
          forModel: `配乐生成好了（${seconds} 秒，${mood}）。${fallback ? '外接音源这次没用上，用的是内置合成器。' : ''}`};
      }
      return {ok: false, code: 'CRAFT_MUSIC_ACTION_UNKNOWN',
        note: 'action 只能是 list / pick / write / volume / clear'};
    }
  };
}


function placeSfx({rel, seconds = 0, label = '', at: rawAt, volume: rawVolume, ctx = {},
  duration = 0, defaultGain = 0.4, sfxName = '', extra = ''}) {
  let at = Number(rawAt);
  if (!Number.isFinite(at) || at < 0) at = 0;
  let moved = false;
  if (duration > 0 && at > duration - 0.05) {
    at = Math.max(0, duration - 0.05);
    moved = true;
  }
  const wanted = Number(rawVolume);
  const volume = Number.isFinite(wanted) ? Math.max(0.05, Math.min(1, wanted)) : defaultGain;
  const secs = Number(seconds) > 0 ? Number(seconds) : 0;
  ctx.onTrack?.({path: rel, atSecond: at, volume, kind: 'sfx', seconds: secs,
    ...(sfxName ? {sfxName} : {})});

  const says = [`${label} 放在第 ${at.toFixed(2)} 秒${secs > 0 ? `，长 ${secs.toFixed(2)} 秒` : ''}，音量 ${volume}`];
  if (moved) says.push(`你要的起点超出了片长 ${duration} 秒，已挪到 ${at.toFixed(2)} 秒`);


  const tracks = typeof ctx.tracks === 'function' ? ctx.tracks() : [];
  const voices = tracks.filter(t => {
    const k = String(t.kind || 'voice');
    return k !== 'music' && k !== 'sfx' && Number(t.seconds) > 0;
  });
  const end = at + Math.max(secs, 0.05);
  const bite = voices.find(t => at < Number(t.from) + Number(t.seconds) && Number(t.from) < end);
  if (bite) {
    says.push(`⚠️ 这一声压在 ${Number(bite.from).toFixed(1)} 秒起的那句念白上，会盖字 —— `
      + '要么挪到句与句之间，要么把音量压到 0.2 以下');
  }
  const near = tracks.filter(t => String(t.kind || '') === 'sfx' && t.path !== rel
    && Math.abs(Number(t.from) - at) < 0.35);
  if (near.length) says.push(`⚠️ 同一秒附近已经有 ${near.length} 个音效，叠在一起会糊`);
  return {
    ok: true, code: 'CRAFT_SFX_ADDED', path: rel, at, seconds: secs, volume,
    note: `${says.join('。')}${extra ? `。${extra}` : ''}`,
    forModel: `加了一声${label}，在第 ${at.toFixed(2)} 秒。渲染后你会听到它和画面上的动作对得上（或对不上）。`
  };
}


function toolSfx({root, sfxSkill = null} = {}) {

  const lastSearch = new Map();

  return {
    name: 'craft_sfx',
    requires: 'video.produce',
    description:
      '给画面配**音效**（一声"唰"、"咔"、"砰"）—— 不是配乐，也不是人声。四种用法：'
      + 'action=list 看能搜的来源与已经加了哪些；'
      + 'action=search 搜（中文直接说，比如"盖章""碎裂"）；'
      + 'action=add 放到片子的某一秒（可以不写 id，直接写 query，取排第一的那条）；'
      + 'action=clear 把加过的音效全撤掉（配乐与人声不动）。'
      + '音效是标点：只给**动作**配（卡片飞入、盖章、碎裂、场景切换、正在打字），'
      + '不要每句话都配，一镜最多两个。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['list', 'search', 'add', 'clear'],
          description: 'list=能搜什么/已加什么；search=搜候选；add=放一个；clear=全撤'},
        query: {type: 'string',
          description: 'search/add 时的检索词。可以直接写中文（"盖章""碎裂""打字"），也可以写英文（stamp / glass break / whoosh）'},
        id: {type: 'string',
          description: 'add 时可选：search 结果里的那一条（形如 openverse:xxxx 或 fs:141563）。不写就取 query 搜出来排第一的'},
        name: {type: 'string',
          description: 'add 时也可以用本机素材库里的文件名（真录音）'},
        source: {type: 'string', enum: ['openverse', 'freesound', 'mixkit', 'kenney', 'pixabay'],
          description: 'search 时可选：指定去哪找。默认 openverse（开放库聚合）；写 freesound/mixkit/kenney 就走本机音效 skill'},
        at: {type: 'number', description: 'add 时从第几秒开始（片子里的绝对秒数，比如 12.4）'},
        volume: {type: 'number', description: 'add 时音量 0.05–1，不填 0.45'},
        maxSeconds: {type: 'number', description: 'search 时最长几秒（默认 5，太长的不像"一声"）'}
      },
      required: ['action'],
      additionalProperties: false
    },
    hint: '先 search 看一眼时长（0.3~2 秒最像一声），再 add 到动作那一帧。'
      + '别往念白中间放（会盖字），放句与句之间；一镜最多两个，多了听着像游戏。',
    async handler(args, ctx = {}) {
      const lib = await import('./studio-sfx-online.mjs');
      const skill = await import('./studio-sfx-skill.mjs');
      const cfg = readCfg(root) || {};
      const duration = Number(ctx.duration) || 0;
      const mine = () => (typeof ctx.tracks === 'function' ? ctx.tracks() : [])
        .filter(t => String(t.kind || '') === 'sfx');
      const key = String(ctx.jobId || 'job');
      const skillInfo = sfxSkill?.script
        ? {ready: fs.existsSync(String(sfxSkill.script)), script: String(sfxSkill.script),
          python: String(sfxSkill.python || skill.skillPython({cfg})), note: '（测试注入）'}
        : skill.skillStatus({cfg, root});

      const skillOpts = () => ({
        script: skillInfo.script,
        python: skillInfo.python,
        run: sfxSkill?.run,
        indexFile: sfxSkill?.indexFile,
        fsys: sfxSkill?.fsys,
        spawnImpl: sfxSkill?.spawnImpl,
        fetchImpl: sfxSkill?.fetchImpl,
      });
      const source = String(args.source || '').trim().toLowerCase();

      const skillSource = skill.SKILL_PROVIDERS.includes(source) ? source : '';


      const skillDefault = skillSource
        || (Array.isArray(cfg.studioSfx?.skillProviders) ? String(cfg.studioSfx.skillProviders[0] || '') : '')
        || 'freesound';


      const secondsOf = r => Number((r?.route === 'skill' ? r.seconds : lib.durationOf(r)) || 0);
      const licenseOf = r => lib.SFX_LICENSE_TEXT[String(r?.license || '').toLowerCase()] || r?.license || '';


      const searchAll = async ({q, limit = 6, maxSeconds = 5}) => {
        const rows = [];
        const notes = [];
        if (!skillSource) {
          const found = await lib.searchSfx({query: q, cfg, limit, maxSeconds});
          if (found.ok) rows.push(...found.results.map(r => ({...r, route: 'openverse'})));
          else notes.push(...(found.notes || []));
        }
        if (!rows.length && skillInfo.ready) {
          const provider = skillDefault;
          const got = await skill.searchViaSkill({
            provider, query: q, limit, maxSeconds,
            ...skillOpts(),
          });
          if (got.ok) {
            rows.push(...got.rows);
            notes.push(`（这些是让本机音效 skill 去 ${provider} 找的）`);
          } else if (skillSource) {
            notes.push(`skill(${provider}) 没成：${got.code}${got.detail ? ` — ${got.detail}` : ''}`);
          }
        }
        return {rows, notes};
      };

      if (args.action === 'list') {
        const have = mine();
        const status = lib.providerStatus({cfg});
        const roots = lib.libraryRoots({cfg, root});
        const library = lib.listLibrary({roots});
        return {
          ok: true,
          code: 'CRAFT_SFX_LISTED',
          note: '音效能搜的开放库（都是真录音，不是合成的）：\n'
            + status.map(s => `- ${s.name}：${s.ready ? '可用' : '没配'}（${s.note}）`).join('\n')
            + `\n- 音效 skill：${skillInfo.ready ? `可用（${skill.SKILL_PROVIDERS.join(' / ')}）` : '没装'}（${skillInfo.note}）`
            + (skillInfo.ready
              ? `\n  · freesound：免 token 直取（带下载量与录音人描述）`
                + `\n  · mixkit：免 key`
                + `\n  · kenney：整包下载（上游改了页面，我们按它现在的签名直链取）`
                + `\n  · pixabay：官方 API 只有图片/视频、没有音效；网页在 Cloudflare 后面（指纹换来换去三次只成一次）→ 别点它`
              : '')
            + (library.length
              ? `\n\n本机素材库 ${library.length} 个（用文件名当 name）：\n`
                + library.slice(0, 40).map(x => `- ${x.name}（${(x.bytes / 1024).toFixed(0)}KB）`).join('\n')
              : `\n\n本机素材库是空的（想加自己的录音，往 ${roots[0]} 里放 wav/mp3）`)
            + (have.length
              ? `\n\n已经加了 ${have.length} 个：${have.map(t => `${t.sfxName || t.path}@${Number(t.from).toFixed(2)}s`).join('、')}`
              : '\n\n现在一个音效都还没加。'),
          forModel: '能搜的来源在上面。中文直接说（"盖章""碎裂""打字"），我会翻成英文去搜。'
            + (skillInfo.ready ? '开放库没有的，可以写 source=freesound|mixkit|kenney 换个库找。' : '')
        };
      }

      if (args.action === 'search') {
        const asked = args.query || args.name || '';
        const {q, hint} = lib.queryFor(asked);
        const {rows, notes} = await searchAll({
          q, limit: 6,
          maxSeconds: Number(args.maxSeconds) > 0 ? Number(args.maxSeconds) : 5,
        });
        if (!rows.length) {
          return {
            ok: false, code: 'SFX_NO_RESULTS',
            note: `没搜到「${asked}」（检索词 ${q || '空'}）。`
              + `\n${notes.join('\n')}`
              + '\n换个更短的说法试试（"盖章"→"stamp"，"碎裂"→"glass break"）。'
          };
        }
        lastSearch.set(key, rows);
        return {
          ok: true,
          code: 'CRAFT_SFX_SEARCHED',
          results: rows.map(r => ({id: r.id, title: r.title, seconds: Number(secondsOf(r).toFixed(2)), license: r.license})),
          note: `「${asked}」${hint ? `（按"${q}"搜）` : ''}找到这些：\n`
            + rows.map((r, i) => `${i + 1}. ${r.id}\n   ${r.title || '(无标题)'}｜${r.creator || '佚名'}｜`
              + `${secondsOf(r).toFixed(2)} 秒｜${licenseOf(r)}`
              + (r.heat ? `｜下载/点赞 ${r.heat}` : '')
              + (r.desc ? `\n   ${String(r.desc).slice(0, 120)}` : '')).join('\n')
            + `\n\n用 add id=${rows[0].id} at=<第几秒> 放进去；或者 add query="${asked}" at=… 直接取第一条。`
            + `\n${notes.join('；')}`,
          forModel: '候选在上面。挑时长像"一声"（0.3~2 秒）且标题对得上的那条；'
            + '标题说的是别的东西（比如"鞋底吱吱"）就不要用。'
            + '描述里写清楚了是什么材质的，优先。'
        };
      }

      if (args.action === 'add') {
        const asked = String(args.query || args.name || '').trim();
        const dir = audioDirFor(ctx);


        if (asked && !args.id) {
          const roots = lib.libraryRoots({cfg, root});
          const taken = await lib.importFromLibrary({name: asked, dir, roots});
          if (taken.ok) {
            const secs = /\.wav$/i.test(taken.file) ? wavSeconds(taken.file) : 0;
            return await placeSfx({rel: taken.rel, seconds: secs, label: `素材库里的「${asked}」`,
              at: args.at, volume: args.volume, ctx, duration, defaultGain: 0.45, sfxName: asked,
              extra: `（来自素材库 ${taken.from}）`});
          }
        }


        let picked = null;
        if (args.id) {
          const cached = lastSearch.get(key) || [];
          picked = cached.find(r => r.id === args.id) || null;
          if (!picked) {
            const again = await searchAll({q: asked ? lib.queryFor(asked).q : '', limit: 6, maxSeconds: 5});
            picked = again.rows.find(r => r.id === args.id) || null;
          }


          if (!picked && skillInfo.ready && /^(fs|px|mk|kn):\d+$/.test(String(args.id))) {
            const prefix = String(args.id).split(':')[0];
            picked = {id: String(args.id), route: 'skill', provider: skill.SKILL_PREFIX[prefix],
              origin: skill.SKILL_PREFIX[prefix], title: String(args.id), creator: ''};
          }
          if (!picked) {
            return {ok: false, code: 'CRAFT_SFX_ID_UNKNOWN',
              note: `没有 ${args.id} 这条（可能你换了一轮，候选已经变了）。先 action=search 再 add。`};
          }
        } else {
          const {q, hint} = lib.queryFor(asked);
          if (!q) return {ok: false, code: 'CRAFT_SFX_QUERY_EMPTY', note: '要写 query（比如"盖章"）或者 id。'};
          const {rows, notes} = await searchAll({q, limit: 6, maxSeconds: 5});
          if (!rows.length) {
            return {
              ok: false, code: 'SFX_NO_RESULTS',
              note: `「${asked}」没搜到（按"${q}"搜）。\n${notes.join('\n')}`
                + '\n换个更短的说法再试，或者往素材库里放一个自己的录音。'
            };
          }
          lastSearch.set(key, rows);
          picked = rows[0];
          if (hint) picked = {...picked, _hint: hint};
        }


        const got = picked.route === 'skill'
          ? await skill.downloadViaSkill({result: picked, dir, cfg, ...skillOpts()})
          : await lib.downloadSfx({result: picked, dir, cfg, spawnImpl: sfxSkill?.spawnImpl});
        if (!got.ok) {
          return {ok: false, code: got.code,
            note: `下这条没成功：${picked.title || picked.id}（${got.code}${got.detail ? `，${got.detail}` : ''}）。`
              + '换一条试试，或者先用没有音效的版本往下走。'};
        }
        const lic = licenseOf(picked);
        const credit = got.credits ? lib.creditLine(got.credits) : '';
        return await placeSfx({
          rel: got.rel, seconds: got.seconds,
          label: `「${picked.title || picked.id}」（${picked.creator || '佚名'}）`,
          at: args.at, volume: args.volume, ctx, duration, defaultGain: 0.45,
          sfxName: String(picked.title || '').slice(0, 24),
          extra: `来源 ${picked.provider}｜${lic}${picked.page ? `｜${picked.page}` : ''}`
            + (credit ? `\n署名已记：${credit}` : ''),
        });
      }

      if (args.action === 'clear') {
        ctx.onSfxClear?.();
        return {ok: true, code: 'CRAFT_SFX_CLEARED', note: '音效全部撤掉了（配乐和念白没动）'};
      }

      return {ok: false, code: 'CRAFT_SFX_ACTION_UNKNOWN',
        note: 'action 只能是 list / search / add / clear'};
    }
  };
}


export const SCORE_MOODS = {
  '冷静科技': {bpm: 96, chords: [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]], lead: [76, 79, 74, 72],
    padGain: 0.17, arpGain: 0.13, drums: {kick: 0.16, snare: 0, hat: 0.020, hatEvery: 2}},
  '紧张': {bpm: 132, chords: [[52, 55, 59], [53, 56, 60], [52, 55, 59], [51, 54, 58]], lead: [71, 72, 71, 70],
    padGain: 0.12, arpGain: 0.16, drums: {kick: 0.17, snare: 0.10, hat: 0.028, hatEvery: 1}},
  '舒缓': {bpm: 72, chords: [[52, 55, 59], [48, 52, 55], [50, 54, 57], [45, 49, 52]], lead: [79, 76, 74, 72],
    padGain: 0.19, arpGain: 0.09, drums: {kick: 0.10, snare: 0, hat: 0, hatEvery: 2}},
  '上扬': {bpm: 104, chords: [[60, 64, 67], [65, 69, 72], [67, 71, 74], [60, 64, 67]], lead: [76, 79, 83, 86],
    padGain: 0.15, arpGain: 0.15, drums: {kick: 0.15, snare: 0.07, hat: 0.022, hatEvery: 1}},
  '悬疑': {bpm: 84, chords: [[50, 53, 57], [50, 54, 57], [49, 52, 56], [48, 51, 55]], lead: [74, 75, 73, 72],
    padGain: 0.14, arpGain: 0.11, drums: {kick: 0.13, snare: 0, hat: 0.012, hatEvery: 4}},
  '温暖': {bpm: 88, chords: [[53, 57, 60], [58, 62, 65], [55, 59, 62], [48, 52, 55]], lead: [77, 81, 79, 76],
    padGain: 0.18, arpGain: 0.12, drums: {kick: 0.12, snare: 0, hat: 0.018, hatEvery: 2}}
};

export async function generateScore({dir, seconds, mood}) {
  fs.mkdirSync(dir, {recursive: true});


  const secs = Math.max(4, Math.min(120, Number(seconds) || 34));


  const safeMood = String(mood || '冷静科技').replace(/[^\w\u4e00-\u9fa5-]/g, '');
  const file = path.join(dir, `craft-score-${safeMood}-${Math.round(secs)}s.wav`);
  const rate = 44100;
  const total = Math.floor(rate * secs);


  const cfg = SCORE_MOODS[mood] || SCORE_MOODS['冷静科技'];

  const midiHz = m => 440 * Math.pow(2, (m - 69) / 12);
  const tap = (buf, i, v) => { if (i >= 0 && i < total) buf[i] += v; };
  const adsr = (t, dur, a, d, s, r) => {
    if (t < 0 || t > dur + r) return 0;
    if (t < a) return t / a;
    if (t < a + d) return 1 - (1 - s) * ((t - a) / d);
    if (t < dur) return s;
    return s * (1 - (t - dur) / r);
  };

  const dryL = new Float32Array(total);
  const dryR = new Float32Array(total);
  const beat = 60 / cfg.bpm;
  const bar = beat * 4;
  const bars = Math.ceil(secs / bar);


  for (let b = 0; b < bars; b++) {
    const chord = cfg.chords[b % cfg.chords.length];
    const f = midiHz(chord[0] - 12);
    const t0 = b * bar;
    const len = Math.min(Math.ceil(bar * rate), total - Math.floor(t0 * rate));
    for (let i = 0; i < len; i++) {
      const t = i / rate;
      const env = adsr(t, bar * 0.85, 0.02, 0.25, 0.55, 0.4);
      if (!env) continue;
      const s = Math.sin(2 * Math.PI * f * t) * 0.55
        + Math.sin(4 * Math.PI * f * t) * 0.12
        + Math.sin(6 * Math.PI * f * t) * 0.05;
      const idx = Math.floor(t0 * rate + i);
      tap(dryL, idx, s * env * 0.30);
      tap(dryR, idx, s * env * 0.30);
    }
  }


  for (let b = 0; b < bars; b++) {
    const chord = cfg.chords[b % cfg.chords.length];
    const t0 = b * bar;
    chord.forEach((note, k) => {
      const f = midiHz(note);
      const detune = 1 + (k - 1) * 0.0012;
      const len = Math.min(Math.ceil(bar * rate * 1.1), total - Math.floor(t0 * rate));
      for (let i = 0; i < len; i++) {
        const t = i / rate;
        const env = adsr(t, bar * 0.9, 0.18, 0.4, 0.7, 0.5);
        if (!env) continue;
        const s = Math.sin(2 * Math.PI * f * detune * t) * 0.5
          + Math.sin(2 * Math.PI * f * 2 * t) * 0.14
          + Math.sin(2 * Math.PI * f * 3 * t) * 0.05;
        const idx = Math.floor(t0 * rate + i);
        const pan = k === 0 ? 0.85 : k === 2 ? 0.65 : 1;
        tap(dryL, idx, s * env * cfg.padGain * pan);
        tap(dryR, idx, s * env * cfg.padGain * (2 - pan));
      }
    });
  }


  const steps = Math.floor(secs / (beat / 2));
  for (let s = 0; s < steps; s++) {
    const b = Math.floor(s / 8);
    const chord = cfg.chords[b % cfg.chords.length];
    const note = chord[[0, 1, 2, 3][s % 4] % 3] + 12 * (s % 8 >= 4 ? 2 : 1);
    const f = midiHz(note);
    const t0 = s * (beat / 2);
    const len = Math.min(Math.ceil(beat / 2 * rate), total - Math.floor(t0 * rate));
    for (let i = 0; i < len; i++) {
      const t = i / rate;
      const env = adsr(t, beat / 2 * 0.6, 0.004, 0.12, 0.25, 0.18);
      if (!env) continue;
      const s2 = Math.sin(2 * Math.PI * f * t) * 0.6 + Math.sin(2 * Math.PI * f * 2 * t) * 0.2;
      const idx = Math.floor(t0 * rate + i);
      const pan = s % 2 ? 0.7 : 1.3;
      tap(dryL, idx, s2 * env * cfg.arpGain * pan * 0.7);
      tap(dryR, idx, s2 * env * cfg.arpGain * (2 - pan) * 0.7);
    }
  }


  for (let b = 0; b < bars; b++) {
    const f = midiHz(cfg.lead[b % cfg.lead.length]);
    const t0 = b * bar;
    const len = Math.min(Math.ceil(bar * rate), total - Math.floor(t0 * rate));
    for (let i = 0; i < len; i++) {
      const t = i / rate;
      const env = adsr(t, bar * 0.7, 0.06, 0.3, 0.6, 0.45);
      if (!env) continue;
      const vib = 1 + Math.sin(2 * Math.PI * 5.2 * t) * 0.004;
      const s = Math.sin(2 * Math.PI * f * vib * t) * 0.5
        + Math.sin(2 * Math.PI * f * 2 * vib * t) * 0.16
        + Math.sin(2 * Math.PI * f * 3 * vib * t) * 0.06;
      const idx = Math.floor(t0 * rate + i);
      tap(dryL, idx, s * env * 0.115);
      tap(dryR, idx, s * env * 0.115);
    }
  }


  let noiseState = 12345;
  const noise = () => {
    noiseState = (noiseState * 1103515245 + 12345) & 0x7fffffff;
    return (noiseState / 0x3fffffff) - 1;
  };
  const dm = cfg.drums || {kick: 0, snare: 0, hat: 0, hatEvery: 2};
  for (let b = 0; b < bars; b++) {
    const t0 = b * bar;
    if (dm.kick > 0) for (const off of [0, 2]) {
      const start = t0 + off * beat;
      for (let i = 0; i < 0.14 * rate; i++) {
        const t = i / rate;
        const env = Math.exp(-t * 26);
        const f = 110 * Math.exp(-t * 30) + 40;
        const s = Math.sin(2 * Math.PI * f * t) * env * 0.45 * (dm.kick / 0.16);
        const idx = Math.floor(start * rate + i);
        tap(dryL, idx, s); tap(dryR, idx, s);
      }
    }
    if (dm.snare > 0) for (const off of [1, 3]) {
      const start = t0 + off * beat;
      for (let i = 0; i < 0.11 * rate; i++) {
        const t = i / rate;
        const env = Math.exp(-t * 34);
        const s = (noise() * 0.75 + Math.sin(2 * Math.PI * 186 * t) * 0.25) * env * dm.snare * 1.6;
        const idx = Math.floor(start * rate + i);
        tap(dryL, idx, s * 0.95); tap(dryR, idx, s * 1.05);
      }
    }
    if (dm.hat > 0) for (let h = 0; h < 8; h += (dm.hatEvery || 2) === 1 ? 1 : 2) {
      const start = t0 + h * (beat / 2);
      for (let i = 0; i < 0.03 * rate; i++) {
        const t = i / rate;
        const env = Math.exp(-t * 140);
        let s = 0;
        for (let k = 0; k < 3; k++) s += noise();
        s = s * env * dm.hat;
        const idx = Math.floor(start * rate + i);
        tap(dryL, idx, s * 0.9); tap(dryR, idx, s * 1.1);
      }
    }
  }


  const wetL = new Float32Array(total);
  const wetR = new Float32Array(total);
  [[dryL, wetL], [dryR, wetR]].forEach(([inBuf, outBuf]) => {
    const combOut = new Float32Array(total);
    for (const d of [1557, 1617, 1491, 1422]) {
      const buf = new Float32Array(d);
      let p = 0;
      for (let i = 0; i < total; i++) {
        const y = buf[p];
        buf[p] = inBuf[i] + y * 0.78;
        p = (p + 1) % d;
        combOut[i] += y * 0.25;
      }
    }
    let prev = combOut;
    for (const d of [225, 556]) {
      const buf = new Float32Array(d);
      const out = new Float32Array(total);
      let p = 0;
      for (let i = 0; i < total; i++) {
        const bufOut = buf[p];
        const y = -prev[i] + bufOut;
        buf[p] = prev[i] + bufOut * 0.5;
        p = (p + 1) % d;
        out[i] = y;
      }
      prev = out;
    }
    outBuf.set(prev);
  });


  const peakOf = [];
  const soft = v => Math.tanh(v * 1.15) * 0.92;
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const t = i / rate;
    const fade = Math.min(1, t / 1.2) * Math.min(1, (secs - t) / 1.5);
    left[i] = soft((dryL[i] * 0.82 + wetL[i] * 0.5) * fade);
    right[i] = soft((dryR[i] * 0.82 + wetR[i] * 0.5) * fade);
    peakOf.push(Math.abs(left[i]), Math.abs(right[i]));
  }
  const peak = peakOf.reduce((m, v) => (v > m ? v : m), 0);
  const norm = peak > 0 ? 0.89 / peak : 1;

  const bytes = total * 4;
  const buf = Buffer.alloc(44 + bytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + bytes, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(bytes, 40);
  let at = 44;
  for (let i = 0; i < total; i++) {
    const l = Math.max(-1, Math.min(1, left[i] * norm));
    const r = Math.max(-1, Math.min(1, right[i] * norm));
    buf.writeInt16LE(Math.round(l * 32767), at); at += 2;
    buf.writeInt16LE(Math.round(r * 32767), at); at += 2;
  }
  try { fs.writeFileSync(file, buf); }
  catch (error) { return {ok: false, code: 'CRAFT_MUSIC_WRITE_FAILED',
    note: String(error?.message || error).slice(0, 120)}; }
  return {ok: true, abs: file, rel: `audio/${path.basename(file)}`,
    note: `生成了 ${Math.round(secs)} 秒「${mood}」配乐`};
}


function toolSing({root, workspace}) {
  return {
    name: 'craft_sing',
    requires: 'video.produce',
    description:
      '让片子里有人**唱**出来（不是念白，是真的带旋律唱）。'
      + '给歌词（中文，一行一句，用「。」断句）就能唱；也可以只给一个曲目名。'
      + '出的是 wav，会自动接进成片的音轨。'
      + '什么时候该用：片尾想收在一句唱词上、或某个情绪点需要人声顶上去。'
      + '唱的人声比较慢（要排队合成），非必要别整片都用。',
    inputSchema: {
      type: 'object',
      properties: {
        lyrics: {type: 'string', description: '歌词，中文，用「。」断句。给曲目名时可以不填'},
        song: {type: 'string', description: '曲目名或别名（如 april-encounter / 四月邂逅）'},
        seconds: {type: 'number', description: '期望时长（秒）。只在心里有数时填'},
        atSecond: {type: 'number', description: '从片子的第几秒开始唱（不填就默认整片铺，通常填一个接近片尾的数）'},
        volume: {type: 'number', description: '音量 0~1.5，人声要盖过配乐但别爆（建议 1.0~1.2）'}
      },
      additionalProperties: false
    },
    hint: '唱不出来时别硬试 —— 先用 craft_speak 配念白，或干脆用配乐，把画面做扎实。',
    async handler(args, ctx) {
      const lyrics = String(args.lyrics || '').trim();
      const song = String(args.song || '').trim();
      if (!lyrics && !song) {
        return {ok: false, code: 'CRAFT_SING_NO_INPUT',
          note: '既没给歌词也没给曲目名',
          forModel: '要给歌词（中文，用「。」断句）或一个曲目名，我才能合成唱歌。'};
      }
      try {
        const {FeiyuSingingService} = await import('./singing-service.mjs');
        const cfg = readCfg(root);
        const svc = new FeiyuSingingService(cfg.voiceOutput?.singing || {});
        const st = svc.status?.() || {};
        if (st.enabled === false) {
          return {ok: false, code: 'CRAFT_SING_DISABLED',
            note: '唱歌服务在配置里是关着的',
            forModel: '唱歌服务没开（配置里 enabled=false）。这种情况用 craft_music 配乐、或 craft_speak 念白。'};
        }
        const out = await svc.synthesize({song, lyrics, title: ctx.edit?.title || ''});
        const relPath = adoptAudio(out.file, ctx, `sing-${Date.now()}.wav`);
        ctx.onTrack?.({path: relPath, atSecond: Number(args.atSecond) || 0,
          volume: Number(args.volume) || 1.1, kind: 'voice'});
        return {ok: true, code: 'CRAFT_SING_DONE', path: relPath,
          note: `唱好了（${Math.round((out.durationSeconds || 0) * 10) / 10} 秒）`,
          forModel: `唱歌合成好了（${Math.round((out.durationSeconds || 0) * 10) / 10} 秒），`
            + `已经接进成片音轨，从第 ${Number(args.atSecond) || 0} 秒起。`
            + `\n**渲全片之后一定要 craft_listen 听一遍**，确认人声真的进去了、没被配乐盖住。`};
      } catch (error) {
        const msg = String(error?.message || error).slice(0, 200);
        return {ok: false, code: 'CRAFT_SING_FAILED', note: msg,
          forModel: `唱歌没合成出来：${msg}`
            + `\n别在原地重试同一个输入。可以：换个曲目名（先让我知道有哪些），`
            + `或者改用 craft_speak 配念白，或者就用 craft_music 的配乐 —— 把画面做扎实更重要。`};
      }
    }
  };
}


let voiceCache = null;
let voiceExitHooked = false;

export async function pickVoiceSynthesizer(vo = {}) {
  const provider = String(vo.provider || 'qwen3-tts');
  const key = [provider, vo.modelDir || '', vo.breezeReferenceAudio || vo.referenceAudio || ''].join('|');
  if (voiceCache && voiceCache.key === key) return voiceCache;
  if (voiceCache) { try { voiceCache.syn?.close?.(); } catch {                       } voiceCache = null; }
  if (!voiceExitHooked) {
    voiceExitHooked = true;
    process.once('exit', () => { try { voiceCache?.syn?.close?.(); } catch {               } });
  }
  if (provider === 'breeze-tts-2') {
    const {BreezeVoiceSynthesizer} = await import('./breeze-voice.mjs');
    voiceCache = {key, how: 'breeze-tts-2', syn: new BreezeVoiceSynthesizer(vo)};
  } else {
    const {QwenVoiceSynthesizer} = await import('./speech-output.mjs');
    voiceCache = {key, how: 'qwen3-tts', syn: new QwenVoiceSynthesizer(vo)};
  }
  return voiceCache;
}


export function closeCraftVoice() {
  const cur = voiceCache;
  voiceCache = null;
  try { cur?.syn?.close?.(); } catch {                }
  return cur?.how || '';
}

function toolSpeak({root, workspace}) {
  return {
    name: 'craft_speak',
    requires: 'video.produce',
    description:
      '给片子里加**念白/旁白**（人声说话，不是唱）。给一段中文文本就行。'
      + '适合开头的引子、转折处的一句点睛、或结尾的收束。'
      + '和配乐、唱歌可以同时存在。'
      + '注意：旁白会占时间，别把画面本来要讲的东西全用嘴说一遍 —— 那就成了解说片。',
    inputSchema: {
      type: 'object',
      properties: {
        text: {type: 'string', description: '要念的中文文本（一段话，越短越好）'},
        atSecond: {type: 'number', description: '从片子的第几秒开始念'},
        volume: {type: 'number', description: '音量 0~1.5（建议 1.2，人声要清楚）'},
        tone: {type: 'string',
          description: '这句话**怎么念**（语气/节奏的自然语言指令，如"像在跟朋友讲话，'
            + '语速偏快，尾音收住，别念成播音腔"）。不填就是默认的"自然、轻松地说话"'},
        speed: {type: 'number',
          description: '语速倍数 0.8~1.25（1=原速）。模型自己**没有语速旋钮**，'
            + '这里是变速不变调；想让它"念慢一点"用 0.85 左右'}
      },
      required: ['text'],
      additionalProperties: false
    },
    hint: '念不出来就别硬上，画面本身能说清的就别加旁白。'
      + '要它"怎么念"就写 tone；嫌快/嫌慢就写 speed。'
      + '工具会告诉你这一段实际几秒、有没有压到上一段念白 —— 压到了就把 atSecond 往后挪。',
    async handler(args, ctx) {
      const text = String(args.text || '').trim();
      if (!text) return {ok: false, code: 'CRAFT_SPEAK_EMPTY', note: '没给要念的文本'};
      const tone = String(args.tone || '').trim().slice(0, 200);
      const speed = Math.max(0.8, Math.min(1.25, Number(args.speed) || 1));
      const at = Number(args.atSecond) || 0;
      try {
        const {synthesizeLocalSpeech} = await import('./speech-output.mjs');
        const cfg = readCfg(root);
        const vo = cfg.voiceOutput || {};
        let file = null;
        let how = '';
        let dur = 0;
        let extraNote = '';


        const sv = cfg.studioVoice || {};
        let edgeSpeedNote = '';
        if (sv.enabled !== false && String(sv.engine || '') === 'edge') {
          try {
            const {EdgeVoiceSynthesizer} = await import('./studio-voice-edge.mjs');
            const out = await new EdgeVoiceSynthesizer(sv).synthesize(text, {instruction: tone, speed, voice: sv.voice});
            file = out?.file || '';
            dur = Number(out?.durationSeconds) || 0;
            how = `edge-tts ${out?.voice || sv.voice || ''}`;
            extraNote = out?.note || '';

            if (Math.abs(speed - 1) > 0.01) edgeSpeedNote = `，语速已折进晓伊的 ${out?.prosody?.rate || '?'}（没再变速不变调地压一遍）`;
          } catch (error) {
            extraNote = `晓伊这次没念出来（${String(error?.message || error).slice(0, 100)}），改用原引擎`;
          }
        }
        if (!file && vo.enabled !== false) {
          try {
            const {syn, how: engine} = await pickVoiceSynthesizer(vo);
            how = engine;


            const out = await syn.synthesize(text, tone ? {instruction: tone} : 'speech');
            file = typeof out === 'string' ? out : (out?.file || out?.path || '');
            dur = Number(out?.durationSeconds) || 0;
          } catch (error) {


            how = `local-speech（${vo.provider || 'qwen3-tts'} 起不来：${String(error?.message || error).slice(0, 60)}）`;
          }
        } else {
          how = 'local-speech（配置里关了）';
        }
        if (!file || !fs.existsSync(file)) {
          file = await synthesizeLocalSpeech(text);
          how = how && how.startsWith('local-speech') ? how : `local-speech（${how || '引擎没出文件'}）`;
        }
        if (!dur) dur = wavSeconds(file);

        let sped = edgeSpeedNote;
        if (Math.abs(speed - 1) > 0.01 && !edgeSpeedNote) {
          const faster = await retimeAudio(file, speed, root);
          if (faster) {
            file = faster;
            if (dur) dur = dur / speed;
            sped = `，并按 ${speed}× 变速（变速不变调）`;
          } else {
            sped = `；**这一次没能变速**（这台机器上 ffmpeg 没跑起来），这一句是原速`;
          }
        }


        const before = (typeof ctx.tracks === 'function' ? ctx.tracks() : [])
          .filter(t => String(t.kind || 'voice') === 'voice')
          .map(t => ({from: Math.max(0, Number(t.from) || 0), seconds: Number(t.seconds) || 0}));
        const overlapped = voiceOverlaps(before, at, dur);
        const relPath = adoptAudio(file, ctx, `speak-${Date.now()}.wav`);
        ctx.onTrack?.({path: relPath, atSecond: at, seconds: dur,
          volume: Number(args.volume) || 1.2, kind: 'voice'});
        const placed = before.length
          ? `\n已经铺好的念白：${before.map(t => (t.seconds > 0
            ? `${t.from.toFixed(1)}–${(t.from + t.seconds).toFixed(1)} 秒`
            : `${t.from.toFixed(1)} 秒起（长度未知）`)).join('、')}`
          : '';
        const warn = overlapped.length
          ? `\n⚠️ **和已有念白重叠了**：${overlapped.map(t =>
            `${t.from.toFixed(1)}–${(t.from + t.seconds).toFixed(1)} 秒那一句`).join('、')}`
            + `还在说，你这段从第 ${at} 秒就开始 —— 两句话会叠在一起，听上去像"上一句还没说完下一句就抢着说"。`
            + `\n把 atSecond 往后挪到那一段结束之后，或把上一句改短/删掉重念。`
          : '';
        return {ok: true, code: 'CRAFT_SPEAK_DONE', path: relPath,
          note: `旁白好了（${how}${extraNote ? `；${extraNote}` : ''}）`,
          forModel: `念白合成好了，已接进成片音轨：从第 ${at} 秒铺到第 `
            + `${dur > 0 ? (at + dur).toFixed(1) : '?'} 秒`
            + `（这一段实际 ${dur > 0 ? dur.toFixed(1) : '未知'} 秒）${sped}。`
            + (extraNote ? `\n${extraNote}` : '')
            + placed + warn
            + `\n**渲全片之后用 craft_listen 听一遍**，确认念白清楚、长度和画面接得上。`};
      } catch (error) {
        const msg = String(error?.message || error).slice(0, 200);
        return {ok: false, code: 'CRAFT_SPEAK_FAILED', note: msg,
          forModel: `念白没合成出来：${msg}\n可以直接用配乐 + 画面，不必卡在这里。`};
      }
    }
  };
}


function toolImage({image}) {
  return {
    name: 'craft_image',
    requires: 'image.generate',
    provider: 'image',
    description:
      '**生成一张图**（这是主视觉来源之一）。要给具体的东西时首选它 —— '
      + '一张脸、一个场景、一件物品、一种气氛。生出来的图会落进作业目录，'
      + '你可以用 `craft_use_image` 把它挂到某一镜上。'
      + '注意：生图要排队（可能几分钟），别用它画"终端窗/概率条"这类几何东西 ——'
      + '那些手写代码更干净也更快。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {type: 'string', description: '画面描述（越具体越好：主体、构图、色调、风格）'},
        purpose: {type: 'string', description: '这张图用来干什么（一句话）'},
        index: {type: 'integer', description: '要挂到第几镜（1 起）。填了就直接接进那一镜，省一步'}
      },
      required: ['prompt'],
      additionalProperties: false
    },
    hint: '**要真人、真人脸、照片质感就用它** —— 你画不出人脸，也不该拿代码硬画人'
      + '（主人否过"代码画出来的诡异人形"）。生图要等（分钟级），等不到或没成，'
      + '就退 craft_frames 或手写简单元素，别把"这一次没成"记成"这里不能生图"。',
    async handler(args, ctx) {
      if (typeof image !== 'function') {
        return {ok: false, code: 'CRAFT_IMAGE_UNAVAILABLE',
          note: '这个环境里没有接上生图能力',
          forModel: '这个环境没接上生图。改用 craft_frames 取图库真实画面，'
            + '或用手写简单元素（终端/条/大字）画这一镜。'};
      }
      const out = await image({prompt: String(args.prompt || '').slice(0, 2000),
        purpose: String(args.purpose || '').slice(0, 100), ctx});
      if (!out?.ok) {


        const code = String(out?.error || out?.code || 'IMAGE_FAILED');
        const human = /QUOTA_EXHAUSTED/.test(code)
          ? '网页生图的额度用完了（要等额度恢复，或换一个来源）'
          : /CAPTCHA/.test(code)
            ? '生图网页弹人机验证了（要在那台机器上点一下才能继续）'
            : /LOGIN/.test(code)
              ? '生图网页的登录态掉了（要在那台机器上重新登录）'
              : /NOT_READY/.test(code)
                ? '生图的浏览器现在没准备好（页面没打开或没连上）'
                : /STILL_DRAWING/.test(code)
                  ? '图还在画，等太久了（先把这一镜用别的办法做，别卡着）'
                  : /UNREACHABLE/.test(code)
                    ? '生图服务这会儿连不上（bridge 没在跑，或端口被别的进程占了）'
                    : /TOKEN_MISSING/.test(code)
                      ? '生图服务的凭据文件不在（这台机器上没配好）'
                      : `生图没成（${code}）`;
        return {ok: false, code: 'CRAFT_IMAGE_FAILED', note: human,
          forModel: `${human}\n**这不是"这个环境没有生图能力"** —— 生图是接上的，只是这一次没成。`
            + '\n换一条路把这一镜做出来：`craft_frames` 从图库取真实画面，'
            + '或用手写简单元素（大字/条/终端窗）。'
            + '\n别把"这一次没成"记成"这里不能生图"，也别因此放弃"人要露脸"那种画面。'};
      }


      if (out?.ok && out.path && fs.existsSync(out.path)) {
        const dir = imgDirFor(ctx);
        fs.mkdirSync(dir, {recursive: true});
        const name = `img-${Date.now()}-${path.basename(String(out.path)).replace(/[^\w.]/g, '_')}`;
        fs.copyFileSync(out.path, path.join(dir, name));
        const rel = `img/${name}`;

        const idx = Number(args.index);
        if (Number.isFinite(idx) && idx > 0) ctx.onImageImage?.({index: idx, rel});
        return {...out, rel, images: [out.path],
          forModel: `图生成好了，已放进作业目录（\`${rel}\`）。`
            + (Number.isFinite(idx) && idx > 0
              ? `\n已挂到第 ${idx} 镜。`
              : `\n要挂到画面上就调 craft_use_image 指定第几镜。`)
            + `\n**渲出来必须 craft_look 看一眼** —— 生图经常和你想的不一样。`};
      }
      return out;
    }
  };
}


function toolUseImage() {
  return {
    name: 'craft_use_image',
    requires: 'video.produce',
    description:
      '把一张图挂到某一镜当画面。'
      + 'action=place 指定 index（第几镜）与 file（图在作业里的相对路径，如 img/xxx.jpg 或 img/lib-xx.jpg）；'
      + 'action=list 看作业里现有哪些图。'
      + '挂上去之后那一镜就显示这张图（她会按构图自动铺满并做 Ken Burns 缓推）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['place', 'list'], description: 'list=看有哪些图；place=挂到某一镜'},
        index: {type: 'integer', description: '第几镜（1 起）'},
        file: {type: 'string', description: '图的相对路径（如 img/img-123.jpg）'},
        caption: {type: 'string', description: '这一镜图上要不要压一句话（短）'}
      },
      required: ['action'],
      additionalProperties: false
    },
    hint: '先 action=list 看有什么图，再 place。',
    async handler(args, ctx) {
      const dir = imgDirFor(ctx);
      if (args.action === 'list') {
        let files = [];
        try { files = fs.readdirSync(dir).filter(f => /\.(jpe?g|png|webp)$/i.test(f)); } catch {}
        return {ok: true, code: 'CRAFT_IMG_LIST', note: `${files.length} 张可用`,
          forModel: files.length
            ? `作业里现有的图：${files.slice(0, 20).join('、')}（都在 img/ 下）`
            : '作业里还没有图。先用 craft_image 生一张，或 craft_frames 从图库取一张。'};
      }
      const idx = Number(args.index);
      const rel = String(args.file || '').trim().replace(/\\/g, '/');
      if (!Number.isFinite(idx) || idx < 1) {
        return {ok: false, code: 'CRAFT_IMG_NO_INDEX', note: '要指定第几镜'};
      }
      if (!rel || !fs.existsSync(path.join(dir, path.basename(rel)))) {
        return {ok: false, code: 'CRAFT_IMG_NOT_FOUND',
          note: `找不到图 ${rel || '(空)'}，先 action=list 看有哪些`};
      }
      ctx.onSceneImage?.({index: idx, rel, caption: String(args.caption || '').slice(0, 40)});
      return {ok: true, code: 'CRAFT_IMG_PLACED', note: `第 ${idx} 镜用上了 ${rel}`,
        forModel: `第 ${idx} 镜已挂上这张图。`
          + `\n**渲出来要 craft_look 看**：图有没有铺对、有没有和字幕打架、要不要压一句话。`};
    }
  };
}


function toolFrames({root}) {
  return {
    name: 'craft_frames',
    requires: 'video.produce',
    description:
      '**素材库**（她的主视觉来源）。三个文件夹：`frames` 真实视频抽帧、'
      + '`generated` 自己生成的图、`stickers` 表情包。每张有标签，按标签或一句话找。'
      + '九种用法**全在 action 的取值里**（每个值就是一件事），先看那个列表再看下面的参数。'
      + '**动图（🎞）取用、发出、挂进片子拿到的都是会动的原图**，不是它的抽帧；'
      + '抽帧只用来打标签、让你看清它在动什么。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['search', 'list', 'pick', 'grab', 'untagged', 'tag', 'sample', 'remove', 'dedupe']},
        query: {type: 'string', description: 'search 时用一句话找，如"有点未来感的空镜"'},
        tags: {type: 'array', items: {type: 'string'},
          description: 'search/pick 时按标签（多个是"同时满足"）；tag 时要补的标签'},
        source: {type: 'string', enum: ['frames', 'generated', 'stickers'],
          description: '限定来源。不填就是三个来源都找'},
        file: {type: 'string', description: 'pick/tag/sample/remove 时的文件，如 stickers/xxx.gif'},
        index: {type: 'integer', description: '要挂到第几镜（可选，填了省一步）'},
        caption: {type: 'string', description: '挂上时压一句话（可选，短）'},
        bvid: {type: 'string', description: 'grab 时的视频号，如 BV1xx411c7mD'},
        at: {type: 'array', items: {type: 'number'}, description: 'grab 时抽哪几秒'},
        title: {type: 'string', description: 'grab 时的视频标题（用来推标签）'},
        reason: {type: 'string', description: 'grab/remove 时的一句话理由（会存下来）'},
        mark: {type: 'string', description: 'grab 时打的标记，默认"精选"'},
        limit: {type: 'integer', description: 'untagged 时看几张（默认 6，最多 8）'},
        apply: {type: 'boolean', description: 'dedupe 时是否真收走重复副本（默认 false＝只试算，不动文件）'},
        purge: {type: 'boolean', description: 'remove 时是否真删（默认 false＝移到 _removed/，可拿回来）'}
      },
      required: ['action'],
      additionalProperties: false
    },
    hint: '库里没有合适的就 craft_image 生一张，或 action=grab 从新视频抽几帧。补标签用 untagged → tag。',
    async handler(args, ctx) {
      const {DEFAULT_LIBRARY_ROOT, SOURCE_LABELS, listItems, summary, readIndex, contentTags,
        setTags, markItem, untaggedItems, markInspected, TAG_VOCAB, TAG_MARKERS, normalizeTags,
        dedupeLibrary, resolveAsset, samplesOf, isAnimated, removeItem, attachSamples,
        SAMPLE_ROLE} = await import('./asset-library.mjs');
      const libRoot = ctx.libraryRoot || DEFAULT_LIBRARY_ROOT;

      if (args.action === 'list') {
        const sum = summary(libRoot);
        const lines = Object.entries(sum.bySource || {})
          .map(([s, c]) => `${s}（${SOURCE_LABELS[s] || s}）：${c} 张`);
        const tagLine = Object.entries(sum.byTag || {})
          .filter(([t]) => !['frames', 'generated', 'stickers'].includes(t))
          .sort((a, b) => b[1] - a[1])
          .map(([t, c]) => `${t}(${c})`).join('、');
        const marks = Object.entries(sum.byMark || {}).map(([m, c]) => `${m}(${c})`).join('、');
        return {ok: true, code: 'CRAFT_LIB_LIST', note: `库里 ${sum.total} 张`,
          forModel: `素材库共 ${sum.total} 张：\n${lines.join('\n')}`
            + (sum.animated ? `\n\n其中 **🎞动图 ${sum.animated} 张**（会动的，取用/发出/挂进片子拿到的都是原动图）。` : '')
            + (sum.samples ? `\n另有 ${sum.samples} 张是动图的**抽帧样本** —— 那不是素材，只是给你看动图在演什么的眼睛，不算进上面那个数。` : '')
            + (tagLine ? `\n\n内容标签分布：${tagLine}` : '')
            + (marks ? `\n标记：${marks}` : '')
            + `\n\n**还有 ${sum.untagged} 张没有内容标签**（抽帧与表情包原始记录里没有画面描述）。`
            + `\n要按标签找就 action=search；想帮这几张补标签就 action=untagged。`};
      }

      if (args.action === 'search') {
        const tags = Array.isArray(args.tags) ? args.tags.map(String).filter(Boolean) : [];
        const source = args.source ? String(args.source) : null;


        let result = null;
        try {
          const {AssetIndex} = await import('./asset-vector.mjs');


          const idx = new AssetIndex({db: ctx.db || null, queue: ctx.queue || null,
            root: libRoot, embed: ctx.embed || null});

          try { idx.sync(); } catch {                   }
          result = await idx.search(String(args.query || ''), {tags, source, limit: 24});
        } catch {

          const items = listItems({tags, source, root: libRoot, limit: 200});
          result = items.length ? {ok: true, code: 'CRAFT_LIB_SEARCH', items}
            : {ok: false, code: 'CRAFT_LIB_NO_MATCH', items: []};
        }
        const items = result.items || [];
        const sum = summary(libRoot);


        if (!sum.total && !items.length) {
          return {ok: true, code: 'CRAFT_LIB_EMPTY', note: '库里还没有图',
            forModel: `素材库还是**空的**（${libRoot}）。`
              + `\n先用 action=grab 从视频抽几帧，或者 craft_image 生一张 —— 生了之后我再帮你收进库。`};
        }


        if (!items.length) {
          const avail = Object.keys(sum.byTag || {})
            .filter(t => !['frames', 'generated', 'stickers'].includes(t)).slice(0, 24).join('、');
          return {ok: false, code: 'CRAFT_LIB_NO_MATCH',
            note: `没有同时满足 ${tags.join('+') || args.query || '(未指定)'} 的图`,
            forModel: (tags.length || args.query)
              ? `库里没有对得上「${[tags.join('」「'), args.query].filter(Boolean).join('」「')}」的图。`
                + `\n库里现有的内容标签：${avail || '(还没有一张补过内容标签)'}。`
                + `\n换个词再找，用 action=untagged 帮还没标签的图补上，或者 craft_image 生一张（要具体的东西时首选）。`
              : `你没给标签也没给 query。库里现有的内容标签：${avail || '(还没有一张补过内容标签)'}。`
                + `\n用 action=list 看库里都有什么。`};
        }
        const shown = items.slice(0, 24);

        const abs = shown.map(x => path.join(libRoot, x.file)).filter(f => fs.existsSync(f));


        const line = x => `- ${x.file}  [${(x.tags || []).join(',')}]`
          + `${(x.animated || isAnimated(x.file)) ? ` 🎞动图${Array.isArray(x.samples) && x.samples.length ? `(${x.samples.length}帧可看)` : ''}` : ''}`
          + `${(x.marks || []).length ? ` ★${x.marks.join('/')}` : ''}`
          + `  ${String(x.from || '').slice(0, 50)}`;
        return {ok: true, code: 'CRAFT_LIB_SEARCH', note: `找到 ${items.length} 张`,


          items: shown.map(x => ({file: x.file, tags: x.tags || [], marks: x.marks || [],
            from: x.from || '', match: x.match || '', similarity: x.similarity ?? null,
            animated: !!(x.animated || isAnimated(x.file)),
            samples: Array.isArray(x.samples) ? x.samples.length : 0})),
          images: abs.slice(0, 6),
          forModel: `找到 ${items.length} 张${tags.length ? `带「${tags.join('、')}」的` : ''}图：\n`
            + shown.map(line).join('\n')
            + `\n\n（前 ${abs.slice(0, 6).length} 张的样子发给你看了）`
            + `\n用 action=pick 取其中一张，file 填上面的路径。`
            + (shown.some(x => x.animated || isAnimated(x.file))
              ? `\n🎞 带这个记号的**是动图**：取它、发它、挂进片子，拿到的都是那张会动的原图。`
                + `\n想确认它怎么动、或给它补标签，用 action=untagged（会把它抽的几帧发给你看）。`
              : '')};
      }

      if (args.action === 'pick') {
        const rel = String(args.file || '').trim().replace(/\\/g, '/');


        if (!rel || rel.includes('..') || path.isAbsolute(rel)) {
          return {ok: false, code: 'CRAFT_LIB_BAD_PATH',
            note: 'file 要填库里的相对路径，如 generated/job_xxx.jpg',
            forModel: 'file 要填库里的相对路径（形如 frames/xxx.jpg 或 generated/xxx.jpg）。'
              + '\n先用 action=search 或 list 找到要哪个。'};
        }
        const idx = readIndex(libRoot);
        const item = idx.items.find(x => x.file === rel);
        if (!item) {
          return {ok: false, code: 'CRAFT_LIB_NOT_FOUND',
            note: `库里没有 ${rel}`,
            forModel: `库里没有 ${rel}。用 action=search 找一张存在的。`};
        }


        const resolved = resolveAsset(rel, libRoot);
        const useItem = resolved.ok ? resolved.item : item;
        if (resolved.followed) {

          const hostRel = useItem.file;
          const src0 = path.join(libRoot, hostRel);
          const out0 = adoptImage(src0, ctx, `lib-${path.basename(hostRel)}`);
          const sceneIdx0 = Number(args.index);
          if (Number.isFinite(sceneIdx0) && sceneIdx0 > 0) {
            ctx.onSceneImage?.({index: sceneIdx0, rel: out0, caption: String(args.caption || '').slice(0, 40)});
          }
          return {ok: true, code: 'CRAFT_LIB_PICKED', rel: out0, note: `取了 ${hostRel}（动图原图）`,
            images: [src0], animated: true,
            forModel: `你给的 \`${rel}\` 是**那张动图的抽帧**（静的一帧），不是素材本身。`
              + `\n已经给你换成**原来的动图**：\`${out0}\`（${hostRel}）。`
              + `\n这样挂进片子/发出去，动效才在；用那一帧就只剩个定格了。`
              + (Number.isFinite(sceneIdx0) && sceneIdx0 > 0
                ? `\n已挂到第 ${sceneIdx0} 镜。`
                : `\n用 craft_use_image action=place 挂到某一镜。`)};
        }
        const src = path.join(libRoot, rel);
        const out = adoptImage(src, ctx, `lib-${path.basename(rel)}`);
        const sceneIdx = Number(args.index);
        if (Number.isFinite(sceneIdx) && sceneIdx > 0) {
          ctx.onSceneImage?.({index: sceneIdx, rel: out, caption: String(args.caption || '').slice(0, 40)});
        }
        const animated = !!(useItem.animated || isAnimated(useItem.file));
        return {ok: true, code: 'CRAFT_LIB_PICKED', rel: out, note: `取了 ${rel}`,
          images: [src], animated,
          forModel: `已取进作业：\`${out}\`（原图 ${rel}，标签 ${(useItem.tags || []).join('/')}${animated ? '，🎞动图原图' : ''}）。`
            + (animated
              ? `\n这是**会动的原图**：挂进片子它就会动。想确认它动的样子用 action=untagged。`
              : '')
            + (Number.isFinite(sceneIdx) && sceneIdx > 0
              ? `\n已挂到第 ${sceneIdx} 镜。`
              : `\n用 craft_use_image action=place 挂到某一镜。`)};
      }

      if (args.action === 'untagged') {
        const limit = Math.max(1, Math.min(8, Number(args.limit) || 6));
        const todo = untaggedItems({source: args.source ? String(args.source) : null, root: libRoot, limit});
        const sum = summary(libRoot);
        if (!todo.length) {
          return {ok: true, code: 'CRAFT_LIB_ALL_TAGGED', note: '每张都有内容标签了',
            forModel: `库里 ${sum.total} 张**都已经有内容标签**了，没有要补的。`
              + (sum.samples ? `\n（另有 ${sum.samples} 张是动图的抽帧样本，它们不算素材、也不用补标签。）` : '')
              + `\n要按标签找图就直接 search。`};
        }


        const views = [];
        const lines = [];
        let blind = 0;
        for (const x of todo) {
          const animated = !!(x.animated || isAnimated(x.file));
          const sm = samplesOf(x, libRoot).map(s => path.join(libRoot, s.file)).filter(f => fs.existsSync(f));
          if (animated && sm.length) {
            views.push(...sm.slice(0, 4));
            lines.push(`- ${x.file}  🎞动图（下面 ${Math.min(4, sm.length)} 张是它的帧，按时间先后）  ${String(x.from || '').slice(0, 50)}`);
          } else if (animated) {
            blind++;
            const self = path.join(libRoot, x.file);
            if (fs.existsSync(self)) views.push(self);
            lines.push(`- ${x.file}  🎞动图（**还没有抽帧样本，看不到它在动什么**；只看到封面帧）  ${String(x.from || '').slice(0, 40)}`);
          } else {
            const self = path.join(libRoot, x.file);
            if (fs.existsSync(self)) views.push(self);
            lines.push(`- ${x.file}  ${String(x.from || '').slice(0, 60)}`);
          }
        }

        try { markInspected(todo.map(x => x.file), libRoot); } catch {                 }
        return {ok: true, code: 'CRAFT_LIB_UNTAGGED', note: `${todo.length} 张待补（还有 ${sum.untagged} 张）`,
          images: views.slice(0, 8),
          forModel: `这 ${todo.length} 张还没有内容标签（库里共 ${sum.untagged} 张没有）：\n`
            + lines.join('\n')
            + `\n\n（上面这些的样子发给你看了）`
            + `\n看完用 action=tag 补标签：file 填**动图/图的路径**（就填上面每行开头的那个），`
            + `tags 填你看到的。`
            + (blind ? `\n注意：有 ${blind} 张动图**看不到它的动法**（没有帧样本）。`
              + `那种情况只按封面能看到的标，别猜它怎么动。` : '')
            + `\n可以用的词：${TAG_VOCAB.join('、')}（近似说法会被自动归并，比如"沙雕"会存成"搞笑"）。`
            + `\n**一张要补 1~3 个标签就够**，别堆。词表外的词也能填，我会照收并告诉你它是表外的。`};
      }

      if (args.action === 'tag') {
        const files = Array.isArray(args.file) ? args.file.map(String)
          : String(args.file || '').split(/[,，\s]+/).filter(Boolean);
        const tags = Array.isArray(args.tags) ? args.tags.map(String).filter(Boolean) : [];
        if (!files.length) {
          return {ok: false, code: 'CRAFT_LIB_NO_FILE', note: '要指定给哪张补标签（file）'};
        }
        if (!tags.length) {
          return {ok: false, code: 'CRAFT_LIB_NO_TAGS', note: '要给出标签（tags）',
            forModel: `你没给标签。可以用的词：${TAG_VOCAB.join('、')}。`
              + `\n看准了再填 —— 标签错了比没标签更坏，检索会把你带到不对的图上。`};
        }
        const done = [];
        const failed = [];
        const followed = [];
        const unknownAll = new Set();
        for (const file of files) {


          const resolved = resolveAsset(file, libRoot);
          if (!resolved.ok) { failed.push(file); continue; }
          const target = resolved.item;
          const r = setTags(target.file, tags, {root: libRoot});
          if (!r.ok) { failed.push(file); continue; }
          for (const u of (r.unknown || [])) unknownAll.add(u);
          if (resolved.followed) followed.push({sample: file, host: target.file});
          done.push({file: target.file, tags: r.tags,
            animated: !!(target.animated || isAnimated(target.file))});
        }
        if (!done.length) {
          return {ok: false, code: 'CRAFT_LIB_TAG_FAILED', note: `这些不在库里：${failed.join('、')}`,
            forModel: `补标签没成：${failed.join('、')} 不在库里。先用 action=untagged 或 list 看真实路径。`};
        }
        return {ok: true, code: 'CRAFT_LIB_TAGGED', note: `补了 ${done.length} 张的标签`,
          forModel: `已补上：\n${done.map(d => `- ${d.file}${d.animated ? ' 🎞动图' : ''} → [${d.tags.join(',')}]`).join('\n')}`
            + (followed.length
              ? `\n\n（你把 ${followed.map(f => f.sample).join('、')} 当成了独立素材 —— 那其实是`
                + `动图的抽帧。标签已经落在**动图本身**上了${followed.map(f => `（${f.host}）`).join('')}，`
                + `这样才搜得到、也才用得上。抽帧本身不算素材，不用单独标。）` : '')
            + (unknownAll.size ? `\n\n注意：${[...unknownAll].join('、')} 不在固定词表里，我照收下了，`
              + `但别的图如果标的是近义词（比如"科技感"vs"科技"），检索时可能对不上。` : '')
            + (failed.length ? `\n没成的：${failed.join('、')}` : '')
            + `\n\n这些标签**检索里立刻生效**，下次 search 就能按它们找到。`
            + `\n还有别的没补的？再调一次 action=untagged。`};
      }

      if (args.action === 'sample') {


        const rel = String(args.file || '').trim().replace(/\\/g, '/');
        if (!rel || rel.includes('..') || path.isAbsolute(rel)) {
          return {ok: false, code: 'CRAFT_LIB_BAD_PATH', note: 'file 要填库里的相对路径，如 stickers/xxx.gif'};
        }
        const target = resolveAsset(rel, libRoot);
        if (!target.ok) {
          return {ok: false, code: 'CRAFT_LIB_NOT_FOUND',
            note: `库里没有 ${rel}`,
            forModel: `库里没有 ${rel}。用 action=search 或 list 找一张存在的。`};
        }
        const gifItem = target.item;
        if (!isAnimated(gifItem.file)) {
          return {ok: true, code: 'CRAFT_LIB_NOT_ANIMATED', note: `${gifItem.file} 是静态图，不用抽帧`,
            images: [path.join(libRoot, gifItem.file)],
            forModel: `\`${gifItem.file}\` 是**静态图**，它自己就是画面，不需要抽帧 —— 抽了也只是同一张图上切一块。直接看它、给它打标签就行。`};
        }
        const gifAbs = path.join(libRoot, gifItem.file);
        if (!fs.existsSync(gifAbs)) {
          return {ok: false, code: 'CRAFT_LIB_FILE_MISSING', note: `${gifItem.file} 不在盘上`};
        }
        try {
          const {frameCountFor, frameIndices, readGifInfo} = await import('./sticker-frames.mjs');
          const {probeFfmpeg, pathFfmpeg, bundledFfmpeg} = await import('./ffmpeg.mjs');
          const {execFile} = await import('node:child_process');
          const {promisify} = await import('node:util');
          const run = (file, args, opts = {}) => promisify(execFile)(file, args, {windowsHide: true, ...opts});


          const stickerDir = path.join(libRoot, 'stickers');
          fs.mkdirSync(stickerDir, {recursive: true});
          const bin = await probeFfmpeg({
            exec: run, probeFile: path.join(stickerDir, 'probe.jpg'),
            candidates: [process.env.DFL_FFMPEG || '', ...pathFfmpeg(), ...bundledFfmpeg()]});
          const stem = path.basename(gifItem.file).replace(/\.[^.]+$/, '');
          const info = (() => { try { return readGifInfo(fs.readFileSync(gifAbs)); } catch { return null; } })();
          const want = frameCountFor({frames: info?.frames || 0});
          const indices = frameIndices({frames: info?.frames || 0, count: want});

          for (const name of fs.readdirSync(stickerDir)) {
            if (name.startsWith(`${stem}-`) && /\.jpe?g$/i.test(name)) {
              try { fs.rmSync(path.join(stickerDir, name), {force: true}); } catch {               }
            }
          }
          if (indices.length) {
            const filter = `select='${indices.map(n => `eq(n\\,${n})`).join('+')}'`;
            await run(bin, ['-hide_banner', '-loglevel', 'error', '-i', gifAbs,
              '-vf', filter, '-vsync', '0', '-q:v', '3', '-y',
              path.join(stickerDir, `${stem}-%02d.jpg`)], {timeout: 60000});
          }
          const made = [];
          const {addItem: addS} = await import('./asset-library.mjs');
          for (const name of fs.readdirSync(stickerDir).sort()) {
            if (!name.startsWith(`${stem}-`) || !/\.jpe?g$/i.test(name)) continue;
            const relSample = `stickers/${name}`;

            addS({file: relSample, source: 'stickers', tags: [], role: SAMPLE_ROLE,
              host: gifItem.file, from: `动图 ${gifItem.file} 的抽帧`, root: libRoot});
            made.push(relSample);
          }
          if (!made.length) {
            return {ok: false, code: 'CRAFT_LIB_SAMPLE_EMPTY', note: '没抽到帧',
              forModel: `${gifItem.file} 没抽出帧来（可能是编码怪）。还是能给它打标签，只按封面能看到的写，别猜它怎么动。`};
          }
          attachSamples(gifItem.file, made, {root: libRoot});
          const abs = made.map(s => path.join(libRoot, s)).filter(f => fs.existsSync(f));
          return {ok: true, code: 'CRAFT_LIB_SAMPLED', note: `抽了 ${made.length} 帧`,
            images: abs.slice(0, 8), samples: made,
            forModel: `\`${gifItem.file}\`（🎞动图）抽了 ${made.length} 帧，按时间先后发给你看了。`
              + `\n**这些帧只是给你看它怎么演的**，不是素材 —— 库里认的素材还是那张动图本身，`
              + `取用/发出/挂进片子拿到的都是它会动的原图。`
              + `\n看完用 action=tag 给它打标签（file 填 \`${gifItem.file}\`）。`};
        } catch (error) {
          return {ok: false, code: 'CRAFT_LIB_SAMPLE_FAILED',
            note: String(error?.message || error).slice(0, 160),
            forModel: `抽帧没成（${String(error?.message || error).slice(0, 120)}）。`
              + `可以只按封面能看到的样子打标签，别猜它的动法。`};
        }
      }

      if (args.action === 'remove') {
        const rel = String(args.file || '').trim().replace(/\\/g, '/');
        if (!rel) return {ok: false, code: 'CRAFT_LIB_NO_FILE', note: '要指定移掉哪张（file）'};
        const purge = args.purge === true;
        const r = removeItem(rel, {root: libRoot, purge, reason: String(args.reason || '')});
        if (!r.ok) {
          return {ok: false, code: 'CRAFT_LIB_NOT_FOUND', note: `库里没有 ${rel}`,
            forModel: `库里没有 ${rel}，不用移。用 action=list 看有哪些。`};
        }
        return {ok: true, code: 'CRAFT_LIB_REMOVED', note: `移掉了 ${rel}`,
          removed: r.removed, samples: r.samples || [],
          forModel: `已经把 \`${rel}\` 从库里移掉${purge ? '（真删了）' : '（移到 _removed/，能拿回来）'}，`
            + `连它的标签一起没了。`
            + ((r.samples || []).length
              ? `\n它挂着的 ${r.samples.length} 张抽帧样本也一并清了 —— 不然会留下几张说不出属于谁的孤儿帧。` : '')
            + `\n以后 search 不会再找到它。要是只想"暂时不用"，其实不用移，找图时不选它就行。`};
      }

      if (args.action === 'dedupe') {
        const dry = dedupeLibrary({root: libRoot});

        if (args.apply !== true) {
          return {ok: true, code: 'CRAFT_LIB_DEDUPE_DRY', note: `能收走 ${dry.movedCount} 个重复副本`,
            forModel: dry.movedCount
              ? `库里有 ${dry.movedCount} 个重复副本（盘上同一张图存了不止一份）：\n`
                + dry.moved.slice(0, 20).map(m => `- ${m.file}（与 ${m.kept} 同一张）`).join('\n')
                + `\n\n**这只是试算，什么都没动。** 要真收走得让主人点头（行动目录里那份重复文件会移到 _dupes/，可逆）。`
              : `库里没有重复副本（${dry.totalFiles} 个文件都各不相同）。`};
        }
        const r = dedupeLibrary({root: libRoot, apply: true});
        return {ok: true, code: 'CRAFT_LIB_DEDUPED', note: `收走 ${r.movedCount} 个副本`,
          forModel: r.movedCount
            ? `收走 ${r.movedCount} 个重复副本（移进 _dupes/，不是删掉，随时能拿回来）。`
              + `\n它们的来源已经并到保留的那份上了，溯源没丢。`
            : '没有重复可收。'};
      }

      if (args.action === 'grab') {
        const bvid = String(args.bvid || '').trim();
        if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) {
          return {ok: false, code: 'CRAFT_FRAMES_BVID_INVALID',
            note: 'bvid 格式不对（应形如 BV1xx411c7mD）'};
        }
        try {
          const {BiliFrames} = await import('./bili-frames.mjs');
          const svc = new BiliFrames({root, ffmpeg: process.env.DFL_FFMPEG || ''});
          const at = Array.isArray(args.at) ? args.at.map(Number).filter(Number.isFinite) : [];
          const got = await svc.grab({bvid, at, count: 3});
          const names = (got?.paths || []).map(f => path.basename(String(f || '')));
          if (!names.length) {
            return {ok: false, code: 'CRAFT_FRAMES_GRAB_EMPTY',
              note: '没抽到帧（可能视频取不到或时长不够）'};
          }


          const title = String(args.title || got?.title || '');
          let intake = null;
          try {
            const {adoptFrames} = await import('./frame-intake.mjs');
            intake = await adoptFrames({
              root, libraryRoot: libRoot, bvid, title,
              paths: got.paths || [], frames: got.frames || [],
              tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
              reason: String(args.reason || ''), mark: String(args.mark || '精选')
            });
          } catch (error) {
            intake = {ok: false, note: `入库失败：${String(error?.message || error).slice(0, 120)}`};
          }
          const firstInJob = got.paths?.length ? adoptImage(got.paths[0], ctx, `lib-${names[0]}`) : null;
          return {ok: true, code: 'CRAFT_FRAMES_GRABBED',
            note: `抽到 ${names.length} 帧，入库 ${intake?.addedCount || 0} 张`,
            rel: firstInJob,
            forModel: `从 ${bvid}${title ? `《${title}》` : ''} 抽到 ${names.length} 帧。`
              + `\n入库：${intake?.note || '(入库没成，帧还在作业里)'}`
              + (intake?.titleTags?.length ? `\n从标题推得的标签：${intake.titleTags.join('、')}（**这是标题里的词，不是有人看过图**）。` : '')
              + (intake?.unknown?.length ? `\n词表外的标签：${intake.unknown.join('、')}（照收下了）。` : '')
              + `\n已经先取了一张进作业${firstInJob ? `（\`${firstInJob}\`）` : ''}，可以直接挂到某一镜。`
              + `\n这几帧的画面**还没人看过** —— 想按内容找它们，用 action=untagged 看图补标签。`};
        } catch (error) {
          return {ok: false, code: 'CRAFT_FRAMES_GRAB_FAILED',
            note: String(error?.message || error).slice(0, 160),
            forModel: '抽帧没成。改用 craft_image 生一张，或直接用手写简单元素画这一镜。'};
        }
      }
      return {ok: false, code: 'CRAFT_FRAMES_ACTION_UNKNOWN',
        note: 'action 只能是 search / list / pick / grab / untagged / tag / sample / remove / dedupe'};
    }
  };
}


function toolVram({vram}) {
  return {
    name: 'craft_vram',


    requires: 'video.produce',
    provider: 'vram',
    description:
      '看一眼显存够不够，或让占用显存的重活（语音识别、生图后端）释放。'
      + 'action=check 看现在够不够；action=release 请它们让出显存。'
      + '在跑重活之前查一下，重活干完释放一下 —— 别把机器占死。',
    inputSchema: {type: 'object', properties: {
      action: {type: 'string', enum: ['check', 'release']},
      needMiB: {type: 'integer', description: 'check 时想预留多少 MiB'}
    }, required: ['action'], additionalProperties: false},
    hint: '显存不够时先把别的大模型放掉，再降级到 CPU 或换做法。',
    async handler(args, ctx) {
      if (typeof vram !== 'function') {
        return {ok: false, code: 'CRAFT_VRAM_UNAVAILABLE', note: '这个环境里没有接上显存检查'};
      }
      return vram({action: args.action === 'release' ? 'release' : 'check',
        needMiB: Number(args.needMiB) || 0, ctx});
    }
  };
}


function toolVerdict() {
  return {
    name: 'craft_verdict',
    requires: 'video.produce',
    description:
      '给出你对这条片的最终判断。这是你**收工的方式** —— '
      + '看完画面、听过声音、改到你觉得可以了，就调它说清楚：'
      + 'pass（可以投）、revise（还要改，说明改哪儿）、stop（这条不做了）。'
      + '判断要基于你**真的看到/听到**的东西，不要凭想象。'
      + '不确定就 revise，不要为了收工而 pass。',
    inputSchema: {
      type: 'object',
      properties: {
        verdict: {type: 'string', enum: ['pass', 'revise', 'stop']},
        why: {type: 'string', description: '用你自己的话说清判断依据'},
        fix: {type: 'string', description: 'verdict=revise 时，具体要改什么'}
      },
      required: ['verdict', 'why'],
      additionalProperties: false
    },
    hint: '',
    async handler(args, ctx) {
      const verdict = ['pass', 'revise', 'stop'].includes(args.verdict) ? args.verdict : 'revise';
      ctx.onVerdict?.(verdict, String(args.why || '').slice(0, 2000),
        String(args.fix || '').slice(0, 2000));
      return {ok: true, code: 'CRAFT_VERDICT', note: `判断：${verdict}`,
        forModel: `已记录你的判断「${verdict}」。这一轮创作结束。`};
    }
  };
}


export function createCraftTools({root, workspace, projectDir, render, look, listen, image, vram, sfxSkill} = {}) {
  return [
    toolWriteScene({root, workspace}),
    toolReadScene({workspace}),
    toolPatchScene({workspace}),
    toolRender({render}),
    toolLook({look}),
    toolListen({listen}),
    toolMusic({root, workspace}),
    toolSfx({root, sfxSkill}),
    toolSing({root, workspace}),
    toolSpeak({root, workspace}),
    toolUseImage(),
    toolFrames({root}),
    toolImage({image}),
    toolVram({vram}),
    toolVerdict()
  ];
}


export function craftCapabilities({render, look, listen, image, vram} = {}) {
  const has = (fn, label) => ({label, ok: typeof fn === 'function'});
  return [has(render, '渲染'), has(look, '看画面'), has(listen, '听声音'),
    has(image, '生图'), has(vram, '显存')];
}


export function craftToolNames() {
  return createCraftTools().map(t => t.name);
}