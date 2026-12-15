import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseStructuredContent } from './model-api.mjs';


const INSTRUCTION = '你只输出一个 JSON 对象，严格符合给定 schema；不要解释，不要输出 JSON 之外的内容。';


const GATEWAY_REJECTED = new Set(['description', 'maxItems', 'minItems', 'uniqueItems',
  'maxLength', 'minLength', 'pattern', 'format', 'examples', 'default', '$comment', 'title']);

export function strictSchema(schema, depth = 0) {
  if (depth > 32 || !schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(item => strictSchema(item, depth + 1));
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (GATEWAY_REJECTED.has(key)) continue;
    out[key] = strictSchema(value, depth + 1);
  }
  if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
    out.required = Object.keys(out.properties);
    if (out.additionalProperties === undefined) out.additionalProperties = false;
  }
  return out;
}


const TRANSIENT = new Set([
  'CODEX_TIMEOUT', 'CODEX_FAILED', 'CODEX_START_FAILED', 'CODEX_OUTPUT_LIMIT',
  'SUMMARY_JSON_INVALID', 'SUMMARY_EMPTY', 'CODEX_INVALID_REPLY',
]);

export function structuredCaller({ cfg = {}, root = '', compatible = null, codexCall = null,
  now = () => Date.now(), cacheDir = '' } = {}) {
  const dir = cacheDir || path.join(root, 'data', 'schema-cache');


  const schemaFile = schema => {
    if (typeof schema === 'string' && schema) return schema;

    const text = JSON.stringify(schema);
    const name = createHash('sha1').update(text).digest('hex').slice(0, 16) + '.json';
    const file = path.join(dir, name);
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(file)) {

        fs.writeFileSync(file, JSON.stringify(strictSchema(schema)), 'utf8');
      }
      return file;
    } catch (error) {

      throw Object.assign(Error('SCHEMA_FILE_UNWRITABLE'), { detail: String(error?.message || error).slice(0, 160) });
    }
  };


  const channel = compatible && typeof compatible.summarize === 'function'
    ? 'api'
    : (typeof codexCall === 'function' ? 'codex' : '');

  const call = async ({ schema, input, model = '', maxTokens = 1200, timeoutSeconds = 0, effort = '' } = {}) => {
    if (!channel) return { ok: false, reason: 'NO_BACKEND', retryable: false };
    if (!schema) return { ok: false, reason: 'SCHEMA_MISSING', retryable: false };
    const text = String(input ?? '');
    if (!text.trim()) return { ok: false, reason: 'INPUT_EMPTY', retryable: false };

    if (channel === 'api') {
      try {
        const result = await compatible.summarize({ schema, input: text, model: model || cfg.model, maxTokens });
        if (!result) return { ok: false, reason: 'SUMMARY_EMPTY', retryable: true };
        return result;
      } catch (error) {
        const reason = String(error?.message || error || 'SUMMARY_CALL_FAILED').slice(0, 120);
        return { ok: false, reason, error: reason, retryable: true };
      }
    }

    let file;
    try { file = schemaFile(schema); }
    catch (error) { return { ok: false, reason: 'SCHEMA_FILE_UNWRITABLE', error: String(error?.detail || error?.message || error).slice(0, 160), retryable: false }; }

    const prompt = `${INSTRUCTION}\n\n${text}\n\n只输出 JSON 对象。`;
    let raw;
    try {
      raw = await codexCall(prompt, { schemaPath: file, model, effort, timeoutSeconds });
    } catch (error) {
      const reason = String(error?.message || error || 'CODEX_FAILED').slice(0, 120);
      return { ok: false, reason, error: reason, retryable: TRANSIENT.has(reason) || !/^[A-Z_]+$/.test(reason) };
    }

    const value = typeof raw === 'string' ? raw : (raw?.text ?? raw);
    if (typeof value !== 'string' || !value.trim()) return { ok: false, reason: 'SUMMARY_EMPTY', retryable: true };
    let data;
    try { data = parseStructuredContent(value); }
    catch { return { ok: false, reason: 'SUMMARY_JSON_INVALID', error: value.slice(0, 160), retryable: true }; }
    return { ok: true, data, usage: raw?.usage || null, model: model || cfg.model };
  };

  call.channel = channel;
  call.schemaFile = schemaFile;
  return call;
}
