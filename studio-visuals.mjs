


const ELEMENT_RULES = [
  {element: 'terminal', words: ['终端', '命令行', 'shell', 'bash', '黑底']},
  {element: 'typewriter', words: ['打字机', '逐字', '敲出', '敲下', '敲入', '一个字一个字', '输入']},
  {element: 'cursor', words: ['光标', '闪烁', '闪动']},
  {element: 'magnifier', words: ['放大镜', '扫过', '掠过']},
  {element: 'probBars', words: ['概率', '概率条', '百分比', '柱状', '条形', '%']},
  {element: 'split', words: ['分屏', '左右', '并排', '对比', '左边', '右边', '一侧', '另一侧']},
  {element: 'garbled', words: ['乱码', '乱字', '答非所问', '一本正经', '胡言', '胡说']},
  {element: 'stamp', words: ['图章', '印章', '盖章', '盖下', '戳']},
  {element: 'highlight', words: ['高亮', '亮起', '点光', '强调']},
  {element: 'jitter', words: ['抖动', '狂闪', '剧烈', '颤抖', '卡住']},
  {element: 'fadeOut', words: ['渐暗', '暗下', '淡出', '收束', '熄灭']},
  {element: 'progressBar', words: ['进度条', '进度']}
];


const KIND_RULES = [
  {kind: 'split', words: ['分屏', '左右并排', '左右分屏', '并排对比']},
  {kind: 'stamp', words: ['图章', '印章', '盖章', '盖下']},
  {kind: 'terminal', words: ['终端', '命令行', '黑底', 'shell']},
  {kind: 'bubble', words: ['气泡', '气泡框', '对话']},
  {kind: 'chart', words: ['概率条', '柱状', '条形', '百分比', '图表']},
  {kind: 'board', words: ['看板', '面板', '卡片', '便签', '列表', '步骤']},
  {kind: 'bigText', words: ['大字', '标题', '口号']}
];

const strip = (text, max = 90) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);


export function pickElements(label) {
  const text = String(label || '');
  const lower = text.toLowerCase();
  const out = [];
  for (const rule of ELEMENT_RULES) {
    if (out.includes(rule.element)) continue;
    if (rule.words.some(w => lower.includes(w.toLowerCase()))) out.push(rule.element);
  }
  return out;
}


export function pickKind(label) {
  const lower = String(label || '').toLowerCase();
  for (const rule of KIND_RULES) {
    if (rule.words.some(w => lower.includes(w.toLowerCase()))) return rule.kind;
  }
  return 'bigText';
}


export function pickQuoted(label) {
  const text = String(label || '');
  const found = [];
  for (const m of text.matchAll(/[「『“‘"`]([^」』”’"`]{1,60})[」』”’"`]/g)) {
    const inner = strip(m[1]);
    if (inner && !found.includes(inner)) found.push(inner);
  }
  return found;
}


const BAR_NAME_BAD = /不到|低于|小于|接近|超过|高于|几乎|齐平|每个|都|一共|平均|大概|至少|其中|全部|各自/;

const BAR_NAME_OK = /^[\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9]{0,5}$/;


export function pickBars(label) {
  const text = String(label || '');
  const bars = [];
  for (const m of text.matchAll(/([^\s、，,。；;：:0-9%（）()]{1,8})\s*(\d{1,3})\s*%/g)) {
    const raw = strip(m[1]).replace(/^[的了个和与及]+/, '');
    const value = Number(m[2]);
    if (BAR_NAME_BAD.test(raw)) continue;
    if (!BAR_NAME_OK.test(raw)) continue;
    if (!Number.isFinite(value) || value < 0 || value > 100) continue;
    if (bars.some(b => b.label === raw)) continue;
    bars.push({label: raw, value});
  }
  return bars;
}


export function pickEvenBars(label) {
  const text = String(label || '');
  const capMatch = text.match(/(?:不到|低于|小于|不超过|均在|都不超过)\s*(\d{1,3})\s*%/);
  const flat = /齐平|难分高下|挤成一团|差不多|不相上下|几乎一样|难分/.test(text);
  if (!capMatch && !flat) return null;
  return {cap: capMatch ? Number(capMatch[1]) : null, flat: true};
}


export function pickSplit(label) {
  const text = String(label || '')

    .replace(/左右\s*(分屏|并排|对比|两侧|两栏|两半)/g, '分屏')

    .replace(/一分为二|两栏对比|两栏/g, '分屏');
  const leftAt = text.search(/左边|左侧|左图|左边是|左:/);
  const rightAt = text.search(/右边|右侧|右图|右边是|右:/);
  if (leftAt < 0 || rightAt < 0 || rightAt <= leftAt) return null;
  const cutTail = s => strip(s.replace(/[；;。，,、]+$/, '').replace(/^[：:，,、\s]+/, ''), 70);
  const left = cutTail(text.slice(leftAt, rightAt).replace(/^左边?|^左侧|^左图|^左[:：]?/, ''));
  const right = cutTail(text.slice(rightAt).replace(/^右边?|^右侧|^右图|^右[:：]?/, ''));
  if (!left || !right) return null;
  return {left, right};
}


export function pickStampText(label, quoted = null) {
  const text = String(label || '');
  const at = text.search(/图章|印章|盖章|盖下|盖上|戳/);
  if (at < 0) return quoted?.[0] && quoted[0].length <= 12 ? quoted[0] : null;

  const after = text.slice(at);
  const m = after.match(/[『「“"']([^』」”"']{1,16})[』」”"']/);
  if (m) return strip(m[1]);

  const m2 = after.match(/(?:盖下|盖上|戳上|印上)\s*([^，,。；;：:、]{1,16})/);
  if (m2) return strip(m2[1]);

  const m3 = after.match(/[：:\-—]\s*([^，,。；;：:、]{1,16})/);
  return m3 ? strip(m3[1]) : null;
}


export function parseSceneVisual(label) {
  const elements = pickElements(label);
  const quoted = pickQuoted(label);
  const bars = pickBars(label);
  const split = elements.includes('split') ? pickSplit(label) : null;


  const stampWords = elements.includes('stamp') ? pickStampText(label, quoted) : null;


  let typed = null;
  if (elements.includes('typewriter') || elements.includes('terminal')) {
    typed = quoted.find(q => q.length >= 4) || quoted[0] || null;
    if (!typed) {

      const m = String(label || '').match(/(?:敲出|敲下|敲入|输入)\s*([^，,。；;：:]{2,40})/);
      if (m) typed = strip(m[1]);
    }
  }

  const props = {};
  if (typed) props.typed = strip(typed, 40);
  if (bars.length) props.bars = bars;

  const even = pickEvenBars(label);
  if (even && !bars.length) props.evenBars = even;
  if (split) props.split = split;
  if (stampWords) props.stamp = strip(stampWords, 14);
  if (elements.includes('garbled')) props.garbled = true;
  if (elements.includes('jitter')) props.jitter = true;
  if (elements.includes('fadeOut')) props.fadeOut = true;
  if (elements.includes('magnifier')) props.magnifier = true;
  if (elements.includes('progressBar')) props.progress = true;
  if (elements.includes('highlight')) props.highlight = true;

  const extra = quoted.filter(q => q !== typed && q !== stampWords).slice(0, 2);
  if (extra.length) props.lines = extra;

  return {kind: split ? 'split' : pickKind(label), elements, props};
}


export function annotateScenes(scenes = []) {
  return (Array.isArray(scenes) ? scenes : []).map(s => ({
    start: Number(s?.start),
    end: Number(s?.end),
    label: strip(s?.label, 60),
    mood: String(s?.mood || 'plain').slice(0, 40),
    visuals: parseSceneVisual(s?.label)
  }));
}


export function visualStats(annotated = []) {
  const counts = {};
  let blank = 0;
  for (const s of annotated) {
    const els = s?.visuals?.elements || [];
    if (!els.length) blank++;
    for (const e of els) counts[e] = (counts[e] || 0) + 1;
  }
  return {counts, blank, total: annotated.length, kinds: annotated.map(s => s?.visuals?.kind || 'bigText')};
}