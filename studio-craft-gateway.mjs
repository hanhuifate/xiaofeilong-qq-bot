


import fs from 'node:fs';


export function imageParts(paths = []) {
  const out = [];
  for (const p of paths.slice(0, 8)) {
    try {
      const buf = fs.readFileSync(p);
      if (buf.length > 12 * 1024 * 1024) continue;
      const ext = String(p).toLowerCase().endsWith('.png') ? 'png' : 'jpeg';
      out.push({type: 'image_url',
        image_url: {url: `data:image/${ext};base64,${buf.toString('base64')}`}});
    } catch {                           }
  }
  return out;
}


export function normalizeUsage(usage) {
  const u = usage;
  if (!u || !Number.isFinite(Number(u.prompt_tokens))) return null;
  const n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    input_tokens: n(u.prompt_tokens),
    cached_input_tokens: Math.min(n(u.prompt_tokens),
      n(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? u.prompt_cache_hit_tokens)),
    output_tokens: n(u.completion_tokens),
  };
}


export function createGatewayChat({endpoint, key, model, fetcher = fetch,
  timeoutMs = 240000, onNote = null} = {}) {
  return async function chat({messages, tools = [], maxTokens = 8000, toolChoice = null} = {}) {
    if (!key) return {ok: false, reason: 'CRAFT_NO_KEY', error: '网关没有可用凭据'};
    const body = {
      model,
      messages: messages.map(normalizeMessage),
      stream: false,
      max_tokens: Math.max(512, Math.min(32768, Number(maxTokens) || 8000)),
      ...(tools.length ? {
        tools: tools.map(t => ({type: 'function',
          function: {name: t.name, description: t.description, parameters: t.inputSchema}})),


        tool_choice: toolChoice || 'auto'
      } : {})
    };
    let response;
    try {
      response = await fetcher(endpoint, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      return {ok: false, reason: timedOut ? 'CRAFT_TIMEOUT' : 'CRAFT_NETWORK',
        error: String(error?.message || error).slice(0, 200)};
    }
    const raw = await response.text();
    if (!response.ok) {
      return {ok: false, reason: 'CRAFT_HTTP_' + response.status,
        error: raw.slice(0, 300)};
    }
    let payload;
    try { payload = JSON.parse(raw); }
    catch { return {ok: false, reason: 'CRAFT_RESPONSE_INVALID', error: raw.slice(0, 200)}; }

    const choice = payload?.choices?.[0];
    const message = choice?.message || {};
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];


    if (!toolCalls.length && choice?.finish_reason === 'length') {
      return {ok: false, reason: 'CRAFT_TRUNCATED',
        error: '输出被 max_tokens 截断（写长代码时尤其容易），需要更大的预算',
        usage: normalizeUsage(payload.usage)};
    }


    const text = typeof message.content === 'string' ? message.content : '';
    if (!toolCalls.length && !text.trim()) {
      return {ok: false, reason: 'CRAFT_EMPTY', error: '模型既没调工具也没给出正文（空回合）',
        usage: normalizeUsage(payload.usage)};
    }
    return {
      ok: true,
      toolCalls,
      content: typeof message.content === 'string' ? message.content : '',
      assistantMessage: {role: 'assistant',
        content: typeof message.content === 'string' ? message.content : '',
        ...(toolCalls.length ? {tool_calls: toolCalls} : {})},
      usage: normalizeUsage(payload.usage)
    };
  };
}


function normalizeMessage(msg) {
  if (!Array.isArray(msg?.content)) return msg;
  const parts = [];
  for (const part of msg.content) {
    if (part?.type === 'image_path') {
      parts.push(...imageParts([part.path]));
      continue;
    }
    parts.push(part);
  }
  return {...msg, content: parts};
}


export function gatewayFromConfig(cfg = {}, root = process.cwd(), gatewayKey = null) {
  const llm = cfg.llm || {};
  const base = String(llm.apiBase || 'http://127.0.0.1:3065/v1').replace(/\/+$/, '');
  let key = '';
  if (typeof gatewayKey === 'function') {
    try { key = String(gatewayKey({settings: llm}).key || ''); }
    catch { key = ''; }
  }
  return {
    endpoint: `${base}/chat/completions`,
    key,
    model: String(cfg.model || llm.model || '')
  };
}