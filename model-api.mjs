


import fs from 'node:fs';
import path from 'node:path';
import { conforms, schemaIssues, normalizeToSchema, coerceToSchema } from './schema-check.mjs';
import { runToolRounds, submitToolDefinition, toolRoundBudget, SUBMIT_TOOL, textReply, wireTools } from './tool-loop.mjs';

export { conforms, schemaIssues, normalizeToSchema, coerceToSchema };


export function parseStructuredContent(text) {
  if (typeof text !== 'string') throw new Error('COMPATIBLE_API_JSON_INVALID');
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  const start = trimmed.indexOf('{');
  if (start >= 0) {
    let depth = 0, inString = false, escaped = false, end = -1;
    for (let i = start; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
    }
    if (end > start) candidates.push(trimmed.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {                              }
  }
  throw new Error('COMPATIBLE_API_JSON_INVALID');
}

const usageOf = body => {
  const usage = body?.usage || {};
  const prompt = Number(usage.prompt_tokens);
  const completion = Number(usage.completion_tokens);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
  return {
    input_tokens: Number.isFinite(prompt) ? prompt : 0,
    cached_input_tokens: Number(usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0) || 0,
    output_tokens: Number.isFinite(completion) ? completion : 0,
    reasoning_output_tokens: Number(usage.completion_tokens_details?.reasoning_tokens ?? 0) || 0
  };
};

const addUsage = (a, b) => {
  if (!a) return b;
  if (!b) return a;
  return {
    input_tokens: (a.input_tokens || 0) + (b.input_tokens || 0),
    cached_input_tokens: (a.cached_input_tokens || 0) + (b.cached_input_tokens || 0),
    output_tokens: (a.output_tokens || 0) + (b.output_tokens || 0),
    reasoning_output_tokens: (a.reasoning_output_tokens || 0) + (b.reasoning_output_tokens || 0)
  };
};

export class CompatibleModel {
  constructor(cfg, root, buildPrompt) {
    const settings = cfg.llm || {};
    this.cfg = cfg;
    this.root = root;
    this.buildPrompt = buildPrompt;
    const base = String(settings.apiBase || '').trim();
    if (!base) throw new Error('COMPATIBLE_API_URL_INVALID');
    this.endpoint = new URL(base.replace(/\/$/, '') + '/chat/completions');
    if (!['http:', 'https:'].includes(this.endpoint.protocol)) throw new Error('COMPATIBLE_API_URL_INVALID');
    if (this.endpoint.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(this.endpoint.hostname))
      throw new Error('COMPATIBLE_API_URL_INVALID');
    const env = String(settings.apiKeyEnv || 'DFL_API_KEY');
    if (!/^[A-Z][A-Z0-9_]{0,79}$/.test(env)) throw new Error('COMPATIBLE_API_KEY_ENV_INVALID');
    this.key = process.env[env] || '';
    if (!this.key && settings.allowAnonymous !== true) throw new Error('COMPATIBLE_API_KEY_MISSING');


    this.tools = [];
    this.onTool = null;
  }

  async request(payload, settings) {
    const headers = { 'content-type': 'application/json' };
    if (this.key) headers.authorization = `Bearer ${this.key}`;
    const response = await fetch(this.endpoint, {
      method: 'POST', headers, body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.max(10000, Math.min(180000, Number(settings.timeoutSeconds || 90) * 1000)))
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`COMPATIBLE_API_HTTP_${response.status}`);
    if (text.length > 2 * 1024 * 1024) throw new Error('COMPATIBLE_API_RESPONSE_TOO_LARGE');
    let body;
    try { body = JSON.parse(text); } catch { throw new Error('COMPATIBLE_API_RESPONSE_INVALID'); }
    return { body, text };
  }

  async answer(cfg, question, history = [], context = {}) {
    const started = Date.now();
    const settings = cfg.llm || {};
    if (context.images?.length && settings.supportsImages === false) throw new Error('MODEL_VISION_UNAVAILABLE');
    const schema = JSON.parse(fs.readFileSync(path.join(this.root, 'reply.schema.json'), 'utf8'));
    const prompt = this.buildPrompt(cfg, question, history, { ...context, webSearchAllowed: false });
    const split = prompt.lastIndexOf('\n');
    const userContent = [{ type: 'text', text: prompt.slice(split + 1) }];
    for (const image of context.images || []) {
      const data = image?.base64 || image?.data;
      if (!data) continue;
      const bytes = Math.floor(String(data).length * 0.75);
      if (bytes > 12 * 1024 * 1024) throw new Error('MODEL_IMAGE_TOO_LARGE');
      userContent.push({ type: 'image_url', image_url: { url: `data:${image.mimeType || image.mime || 'image/jpeg'};base64,${data}` } });
    }
    const payload = {
      model: settings.model || cfg.model,
      messages: [
        { role: 'system', content: prompt.slice(0, split) },
        { role: 'user', content: userContent }
      ],
      stream: false
    };
    const tokenField = settings.maxTokensField === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens';
    payload[tokenField] = Math.max(512, Math.min(8000, Number(settings.maxTokens) || 3000));
    if (['none', 'low', 'medium', 'high'].includes(settings.reasoningEffort)) payload.reasoning_effort = settings.reasoningEffort;
    if (settings.thinking === true) payload.thinking = { type: 'enabled' };
    else if (settings.thinking === false) payload.thinking = { type: 'disabled' };

    const catalog = context.toolCatalog;
    const tools = Array.isArray(catalog?.exposed) ? catalog.exposed : [];
    const toolMode = tools.length > 0 && typeof this.onTool === 'function';

    if (!toolMode) return this.answerJson(payload, schema, settings, started);

    payload.messages[0].content = prompt.slice(0, split)
      + '\n本轮你可以调用下列业务工具；需要外部事实或操作时必须真的调用，'
      + '不要只把"我去查一下"写进正文。资料取到后，用 ' + SUBMIT_TOOL + ' 提交最终回复，'
      + '它必须严格符合以下 JSON Schema：' + JSON.stringify(schema);
    payload.tools = [...wireTools(tools), submitToolDefinition(schema)];
    payload.tool_choice = 'auto';

    let usage = null;
    let reportedModel = '';
    const send = async messages => {
      const { body } = await this.request({ ...payload, messages }, settings);
      usage = addUsage(usage, usageOf(body));
      reportedModel = body?.model || reportedModel;
      const message = body?.choices?.[0]?.message;
      if (!message) throw new Error('COMPATIBLE_API_RESPONSE_INVALID');
      if (body?.choices?.[0]?.finish_reason === 'length') throw new Error('COMPATIBLE_API_OUTPUT_TRUNCATED');
      return message;
    };
    const call = context._host
      ? { chat: String(context._host.chat), epoch: context._host.epoch }
      : { chat: String(context.chatKey || context._host?.chat || '') };
    const run = await runToolRounds({
      messages: payload.messages,
      tools,
      submit: { name: SUBMIT_TOOL, schema },
      send,
      dispatch: this.onTool,
      context,
      call,
      maxRounds: toolRoundBudget(context),
      model: payload.model
    });

    const proseReply = run.reply ? null : textReply(schema, run.message?.content);
    if (!run.reply && proseReply) {
      return {
        ...proseReply,
        usage,
        reportedModel: reportedModel || undefined,
        diagnostics: { toolRounds: run.rounds, usedTools: run.usedTools, failures: run.failures, replySource: 'text' },
        timing: { totalMs: Date.now() - started, turnStartMs: 0 }
      };
    }
    if (!run.reply) {
      const error = new Error(run.stopped === 'exhausted' ? 'COMPATIBLE_API_TOOL_ROUNDS_EXCEEDED' : 'COMPATIBLE_API_REPLY_MISSING');
      error.usage = usage;
      error.reportedModel = reportedModel;
      error.diagnostics = { toolRounds: run.rounds, usedTools: run.usedTools, failures: run.failures };
      throw error;
    }
    return {
      ...run.reply,
      usage,
      reportedModel: reportedModel || undefined,
      timing: { totalMs: Date.now() - started, turnStartMs: 0 },
      provider: 'openai_compatible',
      diagnostics: { toolRounds: run.rounds, usedTools: run.usedTools, failures: run.failures, toolMode: true }
    };
  }


  async answerJson(payload, schema, settings, started) {
    payload.messages[0].content = payload.messages[0].content
      + '\n必须严格符合以下 JSON Schema：' + JSON.stringify(schema);
    payload.response_format = { type: 'json_object' };
    let usage = null;
    let body = null;
    let content = '';
    try {
      const response = await this.request(payload, settings);
      body = response.body;
      usage = usageOf(body);
      const choice = body?.choices?.[0];
      content = choice?.message?.content || '';
      const result = parseStructuredContent(content);


      const check = coerceToSchema(schema, result);
      if (!check.ok) {
        const error = new Error('COMPATIBLE_API_SCHEMA_INVALID');
        error.issues = check.issues.slice(0, 8);
        throw error;
      }
      return {
        ...check.value,
        ...(check.changes.length ? { normalizedFields: check.changes.slice(0, 8) } : {}),
        usage,
        reportedModel: body?.model,
        timing: { totalMs: Date.now() - started, turnStartMs: 0 },
        provider: 'openai_compatible'
      };
    } catch (error) {

      error.usage = error.usage || usage;
      if (body) {
        error.reportedModel = error.reportedModel || body.model;
        error.contentLength = content.length;
        error.finishReason = body?.choices?.[0]?.finish_reason;
        error.responsePreview = content.slice(0, 1000);
      }
      throw error;
    }
  }
}
