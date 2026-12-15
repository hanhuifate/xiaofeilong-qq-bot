


const TOOL_HINT = /(查一下|查查|搜一下|搜搜|搜索|检索|帮我(?:看|查|搜|做|写|改|装|下|跑|测|画)|看看|看一下|瞅一眼|画一|画张|画个|生成|做个|下载|安装|部署|翻译|总结一下|整理|截图|日志|报错|代码|脚本|文件|表格|文档|链接|网址|B站|bilibili|视频|音频|语音|唱|更新|重启|测试|验证|跑一下|打开)/i;


const LOOKUP_HINT = /(天气|气温|温度|下雨|降雨|降水|空气质量|雾霾|台风|新闻|头条|热搜|榜单|股价|股票|汇率|金价|油价|票价|机票|航班|比分|赛况|战绩|排名|限行|营业时间|开门没|关门没|最新|实时|现在几点|几点了|今天几号|周几|上映|票房|发布会)/i;


const OPEN = '“「『（(【[《〈';
const CLOSE = '”」』）)】]》〉';
const STOP = '。！？!?…';
const TRAIL = '。！？!?…”’"\')）】';

function charLen(text) { return Array.from(String(text || '')).length; }


export function turnWeight({ question = '', event = null, context = {} } = {}) {
  const text = String(question || '').trim();
  const images = (context.images?.length || 0) + (event?._imageIds?.length || 0)
    + (event?._stickerId !== undefined && event?._stickerId !== null ? 1 : 0);
  if (images > 0) return { weight: 'full', reason: '带图片或附件' };
  if (!text) return { weight: 'full', reason: '没有可判断的文字' };
  if (/https?:\/\//i.test(text)) return { weight: 'full', reason: '带链接' };
  if (charLen(text) > 160) return { weight: 'full', reason: '问题较长' };
  if (TOOL_HINT.test(text)) return { weight: 'full', reason: '可能要动手或查资料' };
  if (LOOKUP_HINT.test(text)) return { weight: 'full', reason: '问的是此刻的外部事实' };
  const mode = context.mode || '';
  if (mode && mode !== 'direct') return { weight: 'full', reason: `不是被叫到（${mode}）` };
  const interaction = context.interaction || '';
  if (interaction && interaction !== 'chat') return { weight: 'full', reason: `特殊互动（${interaction}）` };
  if (context.quick === false) return { weight: 'full', reason: '调用方要求完整路径' };
  return { weight: 'quick', reason: '日常接梗' };
}


export function quickCfg(cfg = {}) {
  const pacing = cfg.pacing || {};
  const effort = ['low', 'medium', 'high', 'max', 'minimal', 'none'].includes(pacing.quickEffort)
    ? pacing.quickEffort : 'low';
  const out = { ...cfg, reasoningEffort: effort, pacing: { ...pacing, quick: true } };
  if (cfg.llm && typeof cfg.llm === 'object') out.llm = { ...cfg.llm, reasoningEffort: effort };
  return out;
}


export function splitSentences(text) {
  const chars = Array.from(String(text || ''));
  const out = [];
  let buf = '';
  let depth = 0;


  let pendingStop = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    buf += ch;
    const closing = CLOSE.includes(ch);
    if (OPEN.includes(ch)) depth++;
    else if (closing) depth = Math.max(0, depth - 1);
    if (depth !== 0) { if (STOP.includes(ch)) pendingStop = true; continue; }
    if (!STOP.includes(ch) && !(closing && pendingStop)) continue;
    pendingStop = false;
    while (i + 1 < chars.length && TRAIL.includes(chars[i + 1])) buf += chars[++i];
    const part = buf.trim();
    if (part) out.push(part);
    buf = '';
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}


export function splitNatural(text, { maxBubbles = 3, minChars = 140, minBubble = 24 } = {}) {
  const whole = String(text || '').trim();
  if (!whole) return [];
  if (charLen(whole) < minChars) return [whole];
  const paragraphs = whole.split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
  const raw = paragraphs.length > 1 ? paragraphs : splitSentences(whole);
  if (raw.length < 2) return [whole];
  const merged = [];
  let cur = '';
  for (const part of raw) {
    cur = cur ? cur + part : part;
    if (charLen(cur) >= minBubble) { merged.push(cur); cur = ''; }
  }
  if (cur) {
    if (merged.length) merged[merged.length - 1] += cur;
    else merged.push(cur);
  }
  if (merged.length < 2) return [whole];
  if (merged.length > maxBubbles) {
    const head = merged.slice(0, maxBubbles - 1);
    head.push(merged.slice(maxBubbles - 1).join(''));
    return head;
  }
  return merged;
}


const LAYOUT_LINE = /^(?:[-*+•·>#|]|\d+[.、)）]|[（(]\d+[）)]|【|\[\d+\])/;


export function splitMessages(text, { maxBubbles = 3, minChars = 140, minBubble = 24, maxLine = 80 } = {}) {
  const whole = String(text || '').trim();
  if (!whole) return [];
  const lines = whole.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const blurtable = lines.length > 1 && lines.every(line => charLen(line) <= maxLine && !LAYOUT_LINE.test(line));
  if (blurtable) {
    const kept = lines.slice(0, maxBubbles - 1);
    const rest = lines.slice(maxBubbles - 1);
    if (rest.length) kept.push(rest.join(''));
    return kept.filter(Boolean);
  }
  return splitNatural(whole, { maxBubbles, minChars, minBubble });
}


export function replyBubbles(cfg = {}, text = '') {
  const pacing = cfg.pacing || {};
  if (pacing.splitReplies === false) return [String(text || '').trim()].filter(Boolean);
  return splitMessages(text, {
    maxBubbles: Number(pacing.maxBubbles) > 0 ? Number(pacing.maxBubbles) : 3,
    minChars: Number(pacing.splitMinChars) > 0 ? Number(pacing.splitMinChars) : 140,
    minBubble: Number(pacing.minBubble) > 0 ? Number(pacing.minBubble) : 24,
    maxLine: Number(pacing.maxBubbleLine) > 0 ? Number(pacing.maxBubbleLine) : 80,
  });
}
