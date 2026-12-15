


import { createHash } from 'node:crypto';
import { schemaIssues } from './schema-check.mjs';
import { sanitizeReplyText } from './reply-text-guard.mjs';
import { authorize } from './capabilities.mjs';


export const SUBMIT_TOOL = 'submit_qq_reply';


export const REASON = {
  NOT_EXPOSED: 'NOT_EXPOSED',
  NOT_AUTHORIZED: 'NOT_AUTHORIZED',
  SERVICE_UNREADY: 'SERVICE_UNREADY',
  STALE_SCHEMA: 'STALE_SCHEMA',
  CONTEXT_EXPIRED: 'CONTEXT_EXPIRED',
  TOOL_FAILED: 'TOOL_FAILED'
};

const toolName = spec => spec?.name || spec?.function?.name || '';
const toolSchema = spec => spec?.inputSchema || spec?.function?.parameters || { type: 'object', properties: {} };


export function toolSetVersion(tools = []) {
  const lines = (Array.isArray(tools) ? tools : [])
    .map(spec => `${toolName(spec)}:${JSON.stringify(toolSchema(spec))}`)
    .sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16);
}


export function toolExposure({ tools = [], context = {}, owner = '', requesterId = '', blocked = {} } = {}) {
  const exposed = [];
  const hidden = [];
  const event = { user_id: String(requesterId || '') };
  for (const spec of Array.isArray(tools) ? tools : []) {
    const name = toolName(spec);
    if (!name) continue;
    const manual = blocked?.[name];
    if (manual && manual.ok === false) {
      hidden.push({ tool: name, code: manual.code || REASON.NOT_AUTHORIZED, detail: String(manual.detail || '') });
      continue;
    }
    const gate = authorize({ tool: name, args: {}, context, event, owner });
    if (gate.ok) exposed.push(spec);
    else hidden.push({ tool: name, code: gate.code || REASON.NOT_AUTHORIZED, detail: `能力 ${gate.capability || 'unknown'} 未授予` });
  }
  return { exposed, hidden, names: exposed.map(toolName), version: toolSetVersion(exposed) };
}


export function clipToolResult(value, limit = 4000) {
  let text;
  try { text = JSON.stringify(value); } catch { text = JSON.stringify({ error: 'TOOL_RESULT_UNSERIALIZABLE' }); }
  if (text == null) text = 'null';
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…[已截断，原长 ${text.length} 字符]`;
}


export function submitToolDefinition(schema, { name = SUBMIT_TOOL, description, strict = false } = {}) {
  return {
    type: 'function',
    function: {
      name,
      description: description || '提交本轮候选回复、沉默判断和待宿主处理的结构化提议；本函数本身不执行任何外部动作。',
      strict,
      parameters: schema
    }
  };
}


export function wireTools(specs = []) {
  return (Array.isArray(specs) ? specs : []).map(spec => {
    const name = String(spec?.name || spec?.function?.name || '');
    const description = String(spec?.description || spec?.function?.description || '');
    const parameters = spec?.inputSchema || spec?.function?.parameters || { type: 'object', properties: {} };
    return { type: 'function', function: { name, description, parameters } };
  }).filter(spec => spec.function.name);
}

function parseArguments(raw) {
  if (raw == null) return { ok: true, value: {} };
  if (typeof raw === 'object') return { ok: true, value: raw };
  const text = String(raw).trim();
  if (!text) return { ok: true, value: {} };
  try { return { ok: true, value: JSON.parse(text) }; } catch (error) {
    return { ok: false, error: `TOOL_ARGUMENTS_INVALID: ${String(error?.message || error).slice(0, 120)}` };
  }
}


export function textReply(schema, content) {
  const raw = typeof content === 'string' ? content.trim() : '';
  if (!raw) return null;
  const guarded = sanitizeReplyText(raw, schema);

  if (guarded.replyShape && guarded.shouldReply === false) return {shouldReply:false,text:''};
  if (guarded.replyShape && guarded.emptied) return null;
  const prose = (guarded.replyShape ? guarded.text : raw).trim();
  if (!prose) return null;


  return schema?.properties?.shouldReply ? { shouldReply: true, text: prose } : { text: prose };
}

export async function runToolRounds({
  messages = [], tools = [], submit, send, dispatch, context = {}, call = {},
  maxRounds = 4, model = ''
} = {}) {
  if (typeof send !== 'function') throw new Error('TOOL_LOOP_SEND_MISSING');
  const submitName = submit?.name || SUBMIT_TOOL;
  const usedTools = [];
  const failures = [];


  const effects = {};
  let rounds = Math.max(1, Math.min(8, Number(maxRounds) || 4));
  const transcript = Array.isArray(messages) ? messages : [];

  for (let round = 0; round < rounds; round += 1) {


    if (usedTools.length && rounds < 4) rounds = 4;
    const message = await send(transcript, tools);
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    if (!calls.length) {
      return { reply: null, message, usedTools, failures, effects, rounds: round + 1, stopped: 'no_tool_call', model };
    }
    transcript.push({ role: 'assistant', content: message?.content || '', tool_calls: calls });

    for (const entry of calls) {
      const name = String(entry?.function?.name || entry?.name || '');
      const callId = entry?.id || `call_${round}_${usedTools.length}`;
      const parsed = parseArguments(entry?.function?.arguments ?? entry?.arguments);

      if (name === submitName) {
        if (!parsed.ok) {
          transcript.push({ role: 'tool', tool_call_id: callId, content: JSON.stringify({ error: parsed.error }) });
          failures.push({ tool: name, code: 'TOOL_ARGUMENTS_INVALID' });
          continue;
        }
        const issues = submit?.schema ? schemaIssues(submit.schema, parsed.value) : [];
        if (issues.length) {
          transcript.push({
            role: 'tool', tool_call_id: callId,
            content: JSON.stringify({ error: 'REPLY_SCHEMA_INVALID', issues: issues.slice(0, 8) })
          });
          failures.push({ tool: name, code: 'REPLY_SCHEMA_INVALID' });
          continue;
        }
        return { reply: parsed.value, usedTools, failures, effects, rounds: round + 1, stopped: 'submitted', model };
      }

      if (!parsed.ok) {
        transcript.push({ role: 'tool', tool_call_id: callId, content: JSON.stringify({ error: parsed.error }) });
        failures.push({ tool: name, code: 'TOOL_ARGUMENTS_INVALID' });
        continue;
      }

      usedTools.push(name);
      let payload;
      try {
        if (typeof dispatch !== 'function') throw new Error('TOOL_DISPATCH_MISSING');
        const output = await dispatch(name, parsed.value, context, call);
        if (output?.patch && typeof output.patch === 'object') Object.assign(effects, output.patch);
        payload = { ok: true, result: output };
      } catch (error) {
        const code = String(error?.message || error || 'TOOL_FAILED').slice(0, 200);
        payload = { ok: false, error: code };
        failures.push({ tool: name, code });
      }
      transcript.push({ role: 'tool', tool_call_id: callId, content: clipToolResult(payload) });
    }
  }

  return { reply: null, message: null, usedTools, failures, effects, rounds, stopped: 'exhausted', model };
}


export function toolRoundBudget(context = {}) {


  const explicit = Number(context?.toolRounds);
  if (Number.isFinite(explicit) && explicit > 0) return Math.min(12, Math.floor(explicit));
  if (context?._autonomy?.verified) return 8;
  if (context?.pacing === 'quick') return 2;
  return 4;
}
