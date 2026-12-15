import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cachedRouter;
function loadRouter() {
  const file = path.join(os.homedir(), '.codex', 'codex-router', 'merged-models.json');
  const stamp = fs.statSync(file).mtimeMs;
  if (cachedRouter?.stamp !== stamp) cachedRouter = {stamp, models:JSON.parse(fs.readFileSync(file, 'utf8')).models || []};
  return cachedRouter.models;
}
export function routerModel(model) {
  try {
    const id = String(model || '').replace(/^agent2api\//i, '').toLowerCase();
    return loadRouter().find(m => String(m.slug).replace(/^agent2api\//i, '').toLowerCase() === id);
  } catch { return undefined; }
}


export function routerCatalog({ includeHidden = false } = {}) {
  try {
    const models = loadRouter();
    return models
      .filter(m => m && m.slug && (includeHidden || m.visibility === 'list'))
      .map(m => ({
        slug: String(m.slug),
        label: String(m.display_name || m.slug),


        efforts: (m.supported_reasoning_levels || []).map(x => String(x?.effort || '')).filter(Boolean),
        defaultEffort: String(m.default_reasoning_level || ''),
        contextWindow: Number(m.context_window) || null,
        hidden: m.visibility !== 'list',
      }))
      .filter(m => m.slug);
  } catch { return []; }
}
const positive = n => Number.isFinite(Number(n)) && Number(n) > 0 ? Math.floor(Number(n)) : null;


const effectiveModel = cfg => ['agent2api', 'openai_compatible'].includes(cfg.llm?.type) ? cfg.llm.model || cfg.model : cfg.model;


export const UNKNOWN_MODEL_WINDOW = 32768;

export const PROMPT_OVERHEAD_TOKENS = 2048;

export const IMAGE_TOKEN_ALLOWANCE = 4096;


export function resolveWindow(metadata = {}, router = null, opts = {}) {
  const sources = [];
  if (router?.context_window) sources.push({value:positive(router.context_window), by:'router'});


  if (metadata.context_window) sources.push({value:positive(metadata.context_window), by:'gateway'});
  if (metadata.max_input_tokens) sources.push({value:positive(metadata.max_input_tokens), by:'gateway-input'});
  if (opts.contextWindow) sources.push({value:positive(opts.contextWindow), by:'config'});
  const usable = sources.filter(x => x.value);
  if (!usable.length) return {contextWindow:UNKNOWN_MODEL_WINDOW, by:'fallback', all:[]};
  const chosen = usable.reduce((a, b) => (b.value < a.value ? b : a));


  return {contextWindow:chosen.value, by:chosen.by, all:usable};
}


export function familyCap() { return null; }

export function contextPolicy(cfg, metadata = {}, router = routerModel(effectiveModel(cfg))) {
  const opts = cfg.performance?.apiRotation || {};
  const resolved = resolveWindow(metadata, router, opts);
  const contextWindow = resolved.contextWindow;
  const ratio = Math.max(0.5, Math.min(0.9, Number(opts.ratio) || 0.75));


  const compact = [metadata.auto_compact_token_limit, router?.auto_compact_token_limit].map(positive).filter(Boolean);
  const configuredOutput = positive(cfg.llm?.maxTokens);


  const outputCeiling = positive(metadata.max_output_tokens);
  const reserveOutput = Math.min(configuredOutput || 8192, outputCeiling ? Math.max(configuredOutput || 8192, Math.min(outputCeiling, 32768)) : (configuredOutput || 8192));


  const output = reserveOutput + Math.ceil(reserveOutput * 0.25) + PROMPT_OVERHEAD_TOKENS;
  const limit = Math.max(1, Math.min(Math.floor(contextWindow * ratio),
    contextWindow - output - IMAGE_TOKEN_ALLOWANCE,
    positive(opts.maxInputTokens) || Infinity,
    positive(cfg.performance?.rotateInputTokens) || Infinity));

  const binders = [
    {by:'ratio', value:Math.floor(contextWindow * ratio)},
    {by:'window-minus-output', value:contextWindow - output - IMAGE_TOKEN_ALLOWANCE},
    ...(positive(opts.maxInputTokens) ? [{by:'config-maxInputTokens', value:positive(opts.maxInputTokens)}] : []),
    ...(positive(cfg.performance?.rotateInputTokens) ? [{by:'config-rotateInputTokens', value:positive(cfg.performance.rotateInputTokens)}] : []),
  ];
  const binder = binders.reduce((a, b) => (b.value < a.value ? b : a));
  return {model:effectiveModel(cfg), contextWindow, limit, ratio,
    source:resolved.by === 'fallback' ? 'conservative-fallback' : 'model-metadata',
    windowSource:resolved.by,

    windowSources:resolved.all,
    windowConflict:resolved.all.length > 1 && new Set(resolved.all.map(x => x.value)).size > 1,
    limitBinder:binder.by, reserve:{output, promptOverhead:PROMPT_OVERHEAD_TOKENS, imageAllowance:IMAGE_TOKEN_ALLOWANCE, configuredOutput:configuredOutput || null},
    ...(resolved.by === 'fallback' ? {fallbackNote:'没有这个模型的任何窗口声明，按保守值算；需要真实数值请先探测网关元数据'} : {}),
    routerMatched:!!router, autoCompact:compact.length ? Math.min(...compact) : null,


    autoCompactNote:'budget-reference-only'};
}


export const IMAGE_ALLOWANCE_BYTES = 16384;
export function estimateMessages(messages, tools = []) {
  const text = messages.map(m => ({...m, content:Array.isArray(m.content)
    ? m.content.map(c => c.type === 'image_url' ? {type:'image_url'} : c) : m.content}));
  const images = messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(c => c.type === 'image_url').length;
  return Buffer.byteLength(JSON.stringify([text, tools]), 'utf8') + images * IMAGE_ALLOWANCE_BYTES;
}


export const EXCERPT_CHARS = 220;
export function fitApiMessages(messages, tools, policy) {
  const output = structuredClone(messages);
  const before = estimateMessages(output, tools);

  if (before <= policy.limit) return {messages:output, diagnostics:{...policy, beforeEstimate:before, afterEstimate:before, shortened:0, droppedRows:0}};


  const dropped = [];
  const note = {role:'user', content:''};


  const current = output.pop();
  const head = output.shift();
  const middle = output;
  let shortened = 0;
  const buildNote = () => note.content = JSON.stringify({
    historyBoundary:'旧记录已转为**截断原文摘录**（每条只保留开头 ' + EXCERPT_CHARS + ' 字），不是语义摘要，也没有被改写成结论。',
    coverage:{droppedRows:shortened, completeRows:dropped.filter(x => x.complete).length, truncatedRows:dropped.filter(x => !x.complete).length,
      omittedEarlier:Math.max(0, dropped.length - 12), shownRows:Math.min(12, dropped.length)},
    risks:['被截断行的结论、否定或更正可能在后半句，不能只按开头复述',
      '“那个/他刚说的/上面那条”等指代可能指向已不在本请求里的行',
      '未完成的事项（待确认、待补做）可能落在被截断的部分',


      '带图/附件或引用的行被截断后，图与被引原文都不在本请求里（hadAttachment / hadQuote 标出）；不要声称看过图，被引内容要用 qq_context 回查'],
    retrieve:'原文仍在数据库：用 qq_context / qq_memory 按发言人、关键词或 id 回查；不要凭摘录猜结论。',
    excerpts:dropped.slice(-12)});
  while (estimateMessages(head ? [head, note, ...middle, current] : [note, ...middle, current], tools) > policy.limit && middle.length) {
    const removed = middle.shift();
    const raw = typeof removed.content === 'string' ? removed.content : JSON.stringify(removed.content);
    const kept = raw.slice(0, EXCERPT_CHARS);


    let meta = {};
    try {
      const parsed = JSON.parse(raw);
      meta = {id:parsed.id, user:parsed.user, at:parsed.at, status:parsed.status,
        hadAttachment:Array.isArray(parsed.imageIds) && parsed.imageIds.length > 0,
        hadQuote:!!(parsed.quote && (parsed.quote.text || parsed.quote.id))};
    } catch {            }
    dropped.push({role:removed.role, ...(meta.id ? {id:String(meta.id)} : {}), ...(meta.user ? {user:String(meta.user)} : {}),
      ...(meta.at !== undefined ? {at:meta.at} : {}), ...(meta.hadAttachment ? {hadAttachment:true} : {}),
      ...(meta.hadQuote ? {hadQuote:true} : {}),
      excerpt:kept, cutChars:Math.max(0, raw.length - kept.length),


      complete:raw.length <= EXCERPT_CHARS && !meta.hadAttachment && !meta.hadQuote});
    shortened++;
    buildNote();
  }
  const output2 = head
    ? [head, ...(shortened ? [note] : []), ...middle, current]
    : [...(shortened ? [note] : []), ...middle, current];
  output.splice(0, output.length, ...output2);
  const after = estimateMessages(output, tools);

  if (after > policy.limit) throw Object.assign(Error('API_CONTEXT_BUDGET_EXCEEDED'),
    {rejectedBeforeGeneration:true, contextBudget:{...policy, beforeEstimate:before, afterEstimate:after, shortened}});
  return {messages:output, diagnostics:{...policy, beforeEstimate:before, afterEstimate:after, shortened,
    droppedRows:shortened, truncatedRows:dropped.filter(x => !x.complete).length}};
}


export function toolEvidence(tool, data, state, at = new Date().toISOString(), actionKey = '') {
  const selected = [];
  const allowed = new Set(['id','ref','title','text','summary','description','detail','error','reason','status','state','bvid','tid','message_id']);
  function visit(value, depth = 0) {
    if (!value || depth > 3 || selected.join(' ').length > 450) return;
    if (Array.isArray(value)) { value.slice(0, 3).forEach(v => visit(v, depth + 1)); return; }
    if (typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (allowed.has(key) && ['string','number'].includes(typeof item))
        selected.push(`${key}=${String(item).replace(/https?:\/\/\S+/g, '[link]').slice(0, 180)}`);
      else if (item && typeof item === 'object' && !/token|secret|key|config|headers|patch|budget|roster/i.test(key)) visit(item, depth + 1);
    }
  }
  visit(data);
  const outcome = ['ok','failed','unknown','budget_denied'].includes(String(state)) ? String(state) : 'unknown';
  return {tool, state:outcome, at, ...(actionKey ? {actionKey:String(actionKey).slice(0, 200)} : {}),

    ...(outcome !== 'ok' ? {note: outcome === 'unknown' ? '结果未知：没有拿到确定回执，不要当成已成功，也不要直接重放' : '这次没有成功，可按需重试'} : {}),
    excerpt:selected.join('; ').slice(0, 600) || '返回数据无可用文字摘要；需要细节时重新检索。'};
}
