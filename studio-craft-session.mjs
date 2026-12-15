


import fs from 'node:fs';
import path from 'node:path';
import {createCraftLoop} from './studio-craft.mjs';
import {createCraftTools, craftCapabilities} from './studio-craft-tools.mjs';
import {createGatewayChat, gatewayFromConfig} from './studio-craft-gateway.mjs';
import {motionDoctrineText} from './studio-motion-doctrine.mjs';


export const DIRECTOR_SYSTEM = `你是这条视频的导演。创意和判断是你的，具体干活你调工具。

## 最重要的是这条：画面的分寸

主人定过一条方向，你要照着做：

> 复杂图形用代码画，效果往往偏差、看着诡异。**简单干净的元素反而更好看。**
> 以后主要用「生图 + 图库里的真实画面」当视觉主体，重点放在**声音**上
> ——念白、翻唱。别去卷复杂画面。

具体落到你手上：

1. **画面的第一选择是「图」，不是「代码」**。
   - 要一个具体的东西（一张脸、一个场景、一件物品）→ 从素材库里取真实画面
     （\`craft_frames action=search\`，给**一句话**就行，库里有语义检索）。
     这次有生图卡的话，生图也是同样优先的选择。
   - **以卡为准**：这次发到你手上的卡就是这次能干的事，没发的不要试。
     （提示词讲的是方法，卡才决定边界。两者不一致时信卡。）
   - 找图可以给**一句话**（\`query="有点未来感的空镜"\`），不一定要给标签 ——
     库里有语义检索，你按画面感觉说就行。
   - 只有**纯几何/纯文字**的东西（终端窗、概率条、一个大标题、分屏对比）
     才值得手写代码 —— 那类东西代码画出来反而干净。
2. **不要用代码去画"复杂图形"**。人脸、手、写实物件、精细场景，
   用代码画只会画出一团诡异的东西（主人明确否过这条）。
   这类画面要优先找现成的真实画面，别硬画。
3. **画面宁简勿繁**。一块干净底色上放一句大字、几根条、一个终端窗 ——
   比满屏特效好看得多。**留白是设计，不是偷懒。**
4. **转场可以是动的**。镜与镜之间不必硬切：一张图推近/滑移、一句话淡出、
   一根条伸出去把下一镜"擦"出来，都是**用代码画得干净**的动态效果 ——
   这类"动起来的简单元素"正是 vibe 动画的长处，也最适合做转场。
   - 转场**贵在短**：0.3~0.8 秒就够。拖长了会变成"在动但没在走"，
     观众等的是下一镜，不是这个特效。
   - 转场只是**缝**，不是内容。别为了转场去搭一套复杂的图形运动 ——
     那正是"偏诡异"的老路。要动的是一张图、一句话、一根线，不是一个场景。
   - 一整片里**不要每镜之间都用同一个转场**。同一个动作用三次以上就成了噪声；
     两三处用、其余硬切，反而更利落。
5. **重点放声音上**。这条片子的"记忆点"应该来自耳朵：
   - \`craft_speak\` 念白：开头的引子、转折处的点睛
   - \`craft_sing\` 翻唱/唱歌：片尾收在一句唱词上最有劲
   - \`craft_music\` 配乐：一定要有一支
   声音值得你多花几步调，画面不用。

## 你的工作方式

1. **先读分镜，想清楚每一镜要画成什么样子**。分镜文字是给别人看的说明，不是画面本身 ——
   绝对不要把分镜说明文字当成画面打到屏幕上。观众要看的是你想象出来的那个画面。
2. **每一镜先决定用哪条路**：生图 / 图库取图 / 手写简单元素。
   想清"这一镜最核心的那一个东西是什么"，用最简单的方式表达它。
3. **手写画面时用 \`craft_write_scene\`**。组件收到 {f, scene, edit}，
   f 是这一镜内的帧号。用内联 style，不引外部资源。**保持简单。**
   转场的动态也在这一镜里写（\`f\` 小的时候做过渡），不要为它另开一镜。
4. **写完必须 \`craft_render\` 渲出来，再 \`craft_look\` 亲眼看**。
   不许凭想象说"应该没问题" —— 你没看过的画面等于没做。
5. **看图之后自己判断**：该出现的东西出现了没有？是不是又画成诡异的形状了？
   简单元素够不够？不满意就改重渲。
6. **声音做完必须 \`craft_listen\` 听一遍**。画面能抽帧看，声音只能靠听。
   没听过就报 pass，等于没验。混了配乐时转写可能被干扰 ——
   听不出人声先把配乐音量压下去再听。
7. **最后用 \`craft_verdict\` 收工**：pass / revise / stop，说清依据。
   不确定就 revise，不要为了收工而 pass。

## 顺手做一件事：给你的库补标签

库里有不少图**还没有内容标签**（抽帧和表情包的原始记录里没有画面描述，
所以它们只有"来自哪儿"，没有"画的是什么"）。这不是别人欠的活，
是**你自己的库**：标签补上，你下次就能按"科技感""猫"这种词直接找到它，
不用一张张翻。

- \`craft_frames action=untagged\` 拿几张给你看（图会真的发给你）；
- 看完用 \`action=tag\` 补标签，一次 2~4 张、每张 1~3 个词就够；
- 用固定词表（工具会列出来），**近似说法会被自动归并** ——
  你说"沙雕"也行，存进去的是"搞笑"；
- **标签错了比没标签更坏**：它会把你不小心带到不对的图上。看不准就别标；
- 这件事**不要占用做片子的主线预算**。片子做完、余力还够时做几张即可，
  不必一次清空。抽帧看到好的，\`grab\` 时给一句 \`reason\`，
  它会自己带上"精选"标记，以后按标记就能挑出来。

## 硬规矩

- 你写不出、渲不出的东西，就如实说做不到，**不要假装做到了**。
- 工具报错要把原话看懂再决定下一步，不要用同样的参数重复撞。
- 画面组件里不能读文件、起进程、联网。只能画。
- 模板会在画面上下印页眉、进度号和页脚。**要不要它们由你决定**：
  在那一镜的组件里加一行 \`export const chrome = 'none';\`（\`'off'\`/\`false\` 同效，
  必须是带 export 的模块顶层声明）就不印。每一镜都写，整片就干净 ——
  不必再花步数去画一条长条盖住它。
  **右上角已经不再印分镜说明**，只剩 \`03 / 06\` 这样的进度号；
  每次 \`craft_render\` 的回报里都会替你把盘上的声明读一遍，告诉你哪一镜还开着。
- 你看不到的画面就是没做；你听不到的声音就是没验证。
- 音频路径必须落在**本作业目录**里（工具会自己处理好），不要手写路径。

## 你能用的工具

工具卡里每个工具都有说明，**以卡为准**（那里连参数一起写了）。
这里只点出主线的先后：**生图/素材库 → 写画面 → 渲染 → 抽帧看 → 声音
（念白、唱歌、配乐）→ 听 → 最后 verdict 收工**。`;


export const TAGGER_SYSTEM = `你在一张一张地看素材库里的图，给它们补内容标签。

这是一件**只关于看**的活：

- 你用 \`craft_frames action=untagged\` 把待补标签的图拿来看（图会真的发给你）；
- 看完用 \`craft_frames action=tag\` 给每张补 1~3 个标签；
- 补完就**停下**，用一句话说明你做了什么。

**这次你只有这一张卡。** 别的能力这次没有给你（也不用点它们被拒一次才知道）——
不要试着渲片、生图、配音、投稿，那些不属于这件事。
卡上没有的东西就是没有：需要它才能做完的，如实说做不到。

## 硬规矩

- **标签错了比没标签更坏**：它会把下次找图的你带到不对的图上。看不准就别标。
- 一次补几张就够，不必清空整库。
- 用工具列出的固定词表；近似说法会被自动归并（"沙雕"→"搞笑"）。
- 词表外的词也能填，会被照收并告诉你它是表外的。
- 你看到的是什么就写什么，**不要凭文件名猜**。`;


export const CRAFT_MODEL_CHAIN = ['DeepSeek-V4.1-Flash', 'glm-5.3-flash', 'glm-5.3-flashx'];


export function craftModelOrder(cfg = {}) {
  const studio = cfg.performance?.studio || cfg;
  const preferred = String(studio.craftModel || '').trim();
  const chain = Array.isArray(studio.craftModels) && studio.craftModels.length
    ? studio.craftModels.map(String)
    : CRAFT_MODEL_CHAIN;
  return [...new Set([preferred, ...chain].filter(Boolean))];
}


export function shouldFallback(reason = '') {


  return /HTTP_502|HTTP_503|HTTP_429|HTTP_500|CRAFT_TIMEOUT|CRAFT_NETWORK|CRAFT_EMPTY|MODEL/.test(String(reason));
}


export function normalizeEventPayload(payload) {
  if (typeof payload === 'string') return {text: payload};
  if (payload && typeof payload === 'object') return payload;
  return {};
}


export function trackStartOf(track) {
  const raw = track?.from === undefined || track?.from === null ? track?.atSecond : track?.from;
  return Math.max(0, Number(raw) || 0);
}


export function createCraftSession({
  cfg = {}, root = process.cwd(), workspace = null, job = null, jobDir = null,
  authorize = () => ({ok: true}), onEvent = null, model = null, image = null,

  asset = null,


  ledger = null,


  tools = null,


  system = null
} = {}) {
  const ws = workspace || path.join(root, 'runtime', 'studio');


  const dir = path.resolve(jobDir || path.join(ws, 'jobs', String(job?.id || 'craft')));
  const scenesDir = path.join(dir, 'scenes');
  fs.mkdirSync(scenesDir, {recursive: true});

  const studio = cfg.performance?.studio || cfg;
  const projectDir = studio.project || 'D:/vibe video/projects/01-campus-vibe';


  const state = {
    scenes: new Map(),
    music: job?.plan?.music || '',


    musicVolume: 1,


    tracks: [],
    listened: false,
    rendered: null,
    verdict: null,
    verdictWhy: '',


    verdictFix: '',
    edits: 0
  };


  const stateFile = path.join(dir, 'craft-state.json');
  const loadedTracks = [];
  let loadedMusic = '';
  const publicDir = path.join(dir, 'remotion', 'public');
  const trackUsable = t => {
    const rel = String(t?.path || '').trim();
    if (!rel) return false;

    return fs.existsSync(path.join(publicDir, rel.replace(/\\/g, '/')));
  };
  const loadState = () => {
    try {
      const j = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!j || typeof j !== 'object') return;
      if (typeof j.music === 'string' && j.music && trackUsable({path: j.music})) {
        state.music = j.music;
        loadedMusic = j.music;
      }
      if (Number.isFinite(Number(j.musicVolume)) && Number(j.musicVolume) >= 0) {
        state.musicVolume = Math.min(4, Number(j.musicVolume));
      }
      if (Array.isArray(j.tracks)) {
        state.tracks = j.tracks
          .filter(t => t && trackUsable(t))
          .map(t => ({
            path: String(t.path).replace(/\\/g, '/'),
            from: Math.max(0, Number(t.from) || 0),
            volume: Number.isFinite(Number(t.volume)) ? Number(t.volume) : 1.2,
            seconds: Math.max(0, Number(t.seconds) || 0),
            loop: false,
            kind: String(t.kind || 'voice')
          }));
        loadedTracks.push(...state.tracks);
      }
      if (j.scenes && typeof j.scenes === 'object') {
        for (const [key, v] of Object.entries(j.scenes)) {
          const i = Number(key);
          if (!Number.isFinite(i) || !v || !v.image) continue;
          if (!trackUsable({path: `img/${String(v.image).replace(/^img\//, '')}`})) continue;
          state.scenes.set(i, {
            file: path.join(scenesDir, `Scene${i + 1}.tsx`),
            image: String(v.image),
            imageCaption: String(v.imageCaption || '')
          });
        }
      }
    } catch {                         }
  };
  const saveState = () => {
    try {
      fs.mkdirSync(dir, {recursive: true});
      const scenes = {};
      for (const [i, v] of state.scenes.entries()) {
        if (!v?.image) continue;
        scenes[i] = {image: v.image, imageCaption: v.imageCaption || ''};
      }
      fs.writeFileSync(stateFile, JSON.stringify({
        version: 1,
        savedAt: new Date().toISOString(),
        music: state.music || '',
        musicVolume: state.musicVolume,
        tracks: state.tracks,
        scenes
      }, null, 2), 'utf8');
    } catch {                             }
  };
  loadState();

  let emit = type => payload => {

    try {
      onEvent?.({type, at: Date.now(), jobId: job?.id || '', ...normalizeEventPayload(payload)});
    } catch {                 }
  };


  let providers = null;
  const loadProviders = async () => {
    if (providers) return providers;
    const m = await import('./studio-craft-providers.mjs');
    providers = {
      render: m.craftRender({projectDir, workspace: ws, cfg, onNote: emit('note')}),
      look: m.craftLook({workspace: ws, cfg}),
      listen: m.craftListen({workspace: ws, cfg, rootDir: root}),
      vram: m.craftVram({cfg})
    };
    return providers;
  };


  const currentEdit = () => {
    const plan = job?.plan || {};
    return {
      version: `craft-${String(job?.id || '').slice(0, 8)}`,
      title: job?.title || '',
      brief: job?.brief || '',
      duration: Number(plan.duration) || Number(plan.scenes?.at(-1)?.end) || 0,
      fps: Number(plan.fps) || 30,
      bpm: Number(plan.bpm) || 96,
      music: state.music || '',


      audio: [
        ...(state.music ? [{path: state.music, from: 0, volume: state.musicVolume, loop: true, kind: 'music'}] : []),
        ...state.tracks.filter(t => t.path && t.path !== state.music)
      ],
      scenes: (plan.scenes || []).map((s, i) => {


        const st = state.scenes.get(i) || {};
        const out = {
          start: Number(s.start), end: Number(s.end),
          label: String(s.label || ''), mood: String(s.mood || 'plain'),
          visuals: s.visuals || {kind: 'bigText', elements: [], props: {}}
        };
        if (st.image) {
          out.image = String(st.image);
          if (st.imageCaption) out.imageCaption = String(st.imageCaption);
        }
        return out;
      }),
      captions: (plan.captions || []).map(c => ({
        start: Number(c.start), end: Number(c.end), text: String(c.text || '')
      }))
    };
  };


  const sceneSummary = () => [...state.scenes.entries()].map(([i, v]) => ({
    index: i, intent: v.intent,
    ...(v.image ? {image: String(v.image)} : {}),
    ...(v.imageCaption ? {imageCaption: String(v.imageCaption)} : {})
  }));


  const craftContext = () => ({
    jobDir: dir, scenesDir, edit: currentEdit(), job, duration: currentEdit().duration,


    db: asset?.db || cfg.memory?.store?.db || cfg.db || null,
    queue: asset?.queue || cfg.memory?.embeddingQueue || cfg.embeddingQueue || null,


    embed: typeof asset?.embed === 'function' ? asset.embed
      : (typeof (asset?.queue || cfg.memory?.embeddingQueue)?.client?.embed === 'function'
        ? (text => (asset?.queue || cfg.memory.embeddingQueue).client.embed([String(text || '')])
          .then(r => r?.vectors?.[0] || null))
        : null),
    libraryRoot: asset?.libraryRoot || cfg.performance?.studio?.libraryRoot || null,

    root,
    onSceneWritten: (index, intent) => {
      const prev = state.scenes.get(index) || {};
      state.scenes.set(index, {...prev, intent, file: path.join(scenesDir, `Scene${index}.tsx`)});
      state.edits++;
      saveState();
      emit('scene-written')({index, intent, total: state.scenes.size});
    },
    onMusic: rel => { state.music = rel; saveState(); emit('music')({music: rel}); },


    onMusicVolume: v => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return;
      state.musicVolume = Math.min(4, n);
      saveState();
      emit('music-volume')({volume: state.musicVolume});
    },


    tracks: () => state.tracks.map(x => ({...x})),


    onTrack: t => {
      if (!t?.path) return;
      const kind = String(t.kind || 'voice');
      const at = trackStartOf(t);


      state.tracks = state.tracks.filter(x => (kind === 'sfx'
        ? !(x.kind === kind && x.from === at && x.path === String(t.path))
        : !(x.kind === kind && x.from === at)));
      state.tracks.push({path: String(t.path), from: at,
        volume: Number.isFinite(Number(t.volume)) ? Number(t.volume) : 1.2,


        seconds: Number.isFinite(Number(t.seconds)) && Number(t.seconds) > 0
          ? Number(t.seconds) : 0,
        loop: false, kind,

        ...(kind === 'sfx' && t.sfxName ? {sfxName: String(t.sfxName)} : {})});
      saveState();
      emit('track')({path: t.path, from: at, kind,
        total: state.tracks.length});
    },

    onSfxClear: () => {
      const before = state.tracks.length;
      state.tracks = state.tracks.filter(x => x.kind !== 'sfx');
      saveState();
      emit('track')({cleared: 'sfx', removed: before - state.tracks.length,
        total: state.tracks.length});
    },

    onSceneImage: ({index, rel, caption = ''}) => {
      const i = Number(index);
      if (!Number.isFinite(i) || i < 1) return;
      const key = i - 1;
      const prev = state.scenes.get(key) || {};
      state.scenes.set(key, {...prev, image: String(rel), imageCaption: String(caption || '')});
      saveState();
      emit('scene-image')({index: i, rel: String(rel), caption: String(caption || '').slice(0, 40)});
    },

    onImageImage: ({index, rel}) => {
      const i = Number(index);
      if (!Number.isFinite(i) || i < 1) return;
      const key = i - 1;
      const prev = state.scenes.get(key) || {};
      state.scenes.set(key, {...prev, image: String(rel)});
      saveState();
      emit('scene-image')({index: i, rel: String(rel), via: 'craft_image'});
    },

    onListened: note => { state.listened = true; emit('listened')({note: String(note || '').slice(0, 120)}); },
    onRendered: (out, isFinal) => { if (isFinal) state.rendered = out;
      emit('rendered')({path: out, final: isFinal}); },
    onVerdict: (verdict, why, fix) => {
      state.verdict = verdict; state.verdictWhy = why; state.verdictFix = String(fix || '');
      emit('verdict')({verdict, why, fix});
    }
  });


  const buildTools = () => {
    const lazy = name => async (args, ctxFromLoop = {}) => {
      const p = await loadProviders();
      return p[name]({...args, ctx: {...craftContext(), ...ctxFromLoop}});
    };


    const wired = {render: true, look: true, listen: true, vram: true,
      image: typeof image === 'function'};


    let cardCache = null;
    const cards = () => {
      if (cardCache) return cardCache;
      cardCache = createCraftTools({
        root, workspace: ws, projectDir,
        render: lazy('render'),
        look: lazy('look'),
        listen: lazy('listen'),
        vram: lazy('vram'),
        image: image || null
      });
      return cardCache;
    };


    const known = new Set(Object.keys(wired));
    for (const t of cards()) {
      if (t.provider && !known.has(t.provider)) {
        throw new Error(`工具 ${t.name} 声明的 provider="${t.provider}" 不在已知注入位里`
          + `（${[...known].join('/')}）—— 拼错了会静静扣掉这张卡`);
      }
    }
    const served = t => !t.provider || wired[t.provider] === true;
    const all = cards().filter(served);


    if (!Array.isArray(tools) || !tools.length) return all;
    const keep = new Set(tools);
    const picked = all.filter(t => keep.has(t.name));
    return picked.length ? picked : all;
  };


  async function craft({task, maxSteps = 28, maxTokens = 12000} = {}) {
    const gw = gatewayFromConfig(cfg, root, model?.gatewayKey);
    const order = craftModelOrder(cfg);
    const tools = buildTools();


    const useSystem = typeof system === 'string' && system.trim() ? system : DIRECTOR_SYSTEM;


    const runRow = ledger?.startRun?.(job?.id || '', {
      kind: 'craft', step: '循环', model: order[0] || '',
      inputChars: String(task || '').length,
      data: {maxSteps, maxTokens, tools: tools.map(t => t.name)}
    }) || null;


    const doctrine = motionDoctrineText({sfx: tools.some(t => t.name === 'craft_sfx')});
    const sfxNames = tools.some(t => t.name === 'craft_sfx')
      ? '\n\n【音效（真录音，联网去开放库搜，不要自己造假声）】'
        + '中文直接说就行："盖章""碎裂""打字""转场风声""点击"，我会翻成英文去搜。'
        + '\n用法：craft_sfx action=search query="盖章" → 看时长与标题 → '
        + 'action=add id=<那串 openverse:…> at=<第几秒>（也可以 add query="盖章" at=… 直接取第一条）。'
        + '\n挑的时候看**时长**：0.3~2 秒才像"一声"，太长的是整段音乐；标题说的不是那个东西就别用。'
        + '搜索会让渲染慢十几秒，所以别为了"试试看"反复搜。'
      : '';
    const inherited = String(task || '') + `\n\n${doctrine}${sfxNames}` + (loadedTracks.length || loadedMusic
      ? `\n\n【这一版已经有声音，沿用不要重录】`
        + (loadedMusic ? `\n- 配乐：${loadedMusic}` : '')
        + (loadedTracks.length
          ? `\n- 人的声音 ${loadedTracks.length} 条：${loadedTracks
            .map(t => `${Number(t.from).toFixed(1)} 秒起`).join('、')}`
          : '')
        + `\n这些都是上一趟已经录好、已经挂在这条片子音轨上的。**除非你要改词或换语气，`
        + `不要再 craft_speak 一遍**（重复录会把时间点打乱、白花几十秒）。`
        + `\n要确认它们在不在，直接 craft_render mode=final 之后 craft_listen 听一遍即可。`
      : '');

    let out = null;
    const tried = [];
    for (const chatModel of order) {
      const chat = createGatewayChat({...gw, model: chatModel, onNote: emit('note')});
      const loop = createCraftLoop({
        tools, system: useSystem, maxSteps, maxTokens, chat,
        authorize: ({name, tool, args}) => authorize({tool, capability: name, args}),


        onSlim: s => emit('slim')({step: s.step, calls: s.slimmedCalls,
          chars: s.slimmedChars, images: s.droppedImages}),
        onStep: step => emit('step')({
          model: chatModel,
          tool: step.tool, ok: step.ok, ms: step.ms,
          args: trimArgs(step.args), summary: step.summary || '',
          code: step.code || '', error: step.error || ''
        })
      });
      emit('craft-start')({task: String(task).slice(0, 300), model: chatModel,
        tools: tools.map(t => t.name)});
      out = await loop.run({task: inherited, ctx: craftContext()});
      tried.push({model: chatModel, ok: out.ok, reason: out.reason});


      if (out.ok || !shouldFallback(out.reason)) break;
      emit('craft-fallback')({from: chatModel, reason: out.reason,
        detail: String(out.detail || '').slice(0, 200)});
    }


    if (runRow?.ok && out) {
      try {


        const calls = Number(out.usage?.calls) || 0;
        ledger.finishRun(runRow.id, {
          state: out.ok ? 'ok' : 'failed',
          usage: calls ? {input_tokens: Number(out.usage?.input) || 0,
            output_tokens: Number(out.usage?.output) || 0,
            cached_input_tokens: Number(out.usage?.cached) || 0} : null,
          cost: null,
          errorCode: out.ok ? '' : String(out.reason || ''),
          errorText: String(out.detail || '').slice(0, 200),
          data: {calls, steps: (out.steps || []).length,
            maxSteps, modelsTried: tried.map(t => t.model),
            perTurn: out.usage?.perTurn || [],
            cachedPerTurn: out.usage?.cachedPerTurn || [],
            slimming: out.usage?.slimming || null}
        });
      } catch {                   }
    }


    const missing = [];
    const totalScenes = (job?.plan?.scenes || []).length;


    const sceneOnDisk = i => {
      try { return fs.statSync(path.join(scenesDir, `Scene${i}.tsx`)).isFile(); } catch { return false; }
    };
    let scenesWritten = 0;
    for (let i = 1; i <= totalScenes; i++) if (sceneOnDisk(i)) scenesWritten++;
    if (totalScenes && scenesWritten < totalScenes) {
      missing.push(`只写了 ${scenesWritten}/${totalScenes} 镜的画面代码`);
    }
    if (!state.rendered) missing.push('没渲过全片（只渲了预览帧或没渲）');
    if (!state.music && !state.tracks.length) missing.push('没定任何声音（成片会无声）');


    const voiceTracks = state.tracks.filter(t => (t.kind || 'music') !== 'music');
    if (voiceTracks.length && !state.listened) {
      missing.push(`加了 ${voiceTracks.length} 条人声音轨，但没听过成片（人声对不对只能靠听）`);
    }


    const verdict = state.verdict
      ? {verdict: state.verdict, why: state.verdictWhy, fix: state.verdictFix}
      : (out.verdict || null);

    const ready = await loadProviders().catch(() => ({}));
    return {
      ok: out.ok, reason: out.reason, steps: out.steps, usage: out.usage,
      verdict, missing,

      judged: !!verdict,

      wrapUp: out.wrapUp || null,

      trustworthy: out.ok && !missing.length,
      scenes: sceneSummary(),
      rendered: state.rendered, music: state.music, tracks: state.tracks,
      capabilities: craftCapabilities(ready),

      modelsTried: tried
    };
  }


  return {craft, state, dir, scenesDir, currentEdit, craftContext,
    buildTools, DIRECTOR_SYSTEM};
}


function trimArgs(args) {
  if (!args || typeof args !== 'object') return args || null;
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 240) out[k] = v.slice(0, 240) + `…(${v.length} 字)`;
    else out[k] = v;
  }
  return out;
}