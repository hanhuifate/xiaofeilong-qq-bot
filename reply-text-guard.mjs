


import { cleanReplyText, unescapeOnce } from './text-clean.mjs';
import { isInternalRecordDump } from './internal-record-guard.mjs';


const SIGNATURE = [
  'shouldReply', 'mood', 'memoryUpdates', 'socialUpdate', 'memoryControl', 'replyAssessment',
  'interactionBoundary', 'imageNotes', 'memoryQuery', 'doubaoImage', 'browserAction',
  'wakePlan', 'videoStudio', 'avatarUserId', 'pokeTarget'
];

const SIGNATURE_NAME_SOURCE = SIGNATURE.join('|');
const SIGNATURE_RE = new RegExp('"(' + SIGNATURE_NAME_SOURCE + ')"\\s*:', 'g');
const REPLY_SHAPE_REASON = 'reply-shape-json';

const RECORD_ROLE_RE = /"role"\s*:\s*"(?:user|assistant|system)"/g;
const RECORD_FIELD_RE = /"(?:speaker|forUser|replyToUser|addressedToOthers|audience|at|imageIds)"\s*:/g;
const RECORD_ID_RE = /"id"\s*:\s*"[^"]*:[^"]*:(?:user|assistant|system)"/g;

const MAX_SPANS = 400;

function isPlain(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}


function hasMood(value, schema) {
  const mood = value?.mood;
  if (!isPlain(mood)) return false;
  if (typeof mood.label !== 'string') return false;
  const label = schema?.properties?.mood?.properties?.label;
  if (Array.isArray(label?.enum) && !label.enum.includes(mood.label)) return false;
  return typeof mood.intensity === 'number' || typeof mood.reason === 'string';
}


function onlyKnownKeys(value, schema) {
  const props = schema?.properties;
  if (!props) return true;
  return Object.keys(value).every(key => Object.prototype.hasOwnProperty.call(props, key));
}


function extractObject(raw) {
  const trimmed = String(raw || '').trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]?.trim()) candidates.push(fenced[1].trim());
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
      if (isPlain(value)) return value;
    } catch {              }
  }
  return null;
}


export function looksLikeReplyObject(value, schema = {}) {
  return isReplyEnvelope(value, schema, 0);
}

function isReplyEnvelope(value, schema, depth) {
  if (!isPlain(value)) return false;
  if (typeof value.text !== 'string') return false;
  if (!onlyKnownKeys(value, schema)) return false;
  if (value.shouldReply === false) return true;
  const signatureCount = Object.keys(value).filter(key => SIGNATURE.includes(key)).length;
  if (signatureCount >= 2) return true;
  if (hasMood(value, schema)) return true;
  if (depth < 2 && value.text.trim()) {
    const nested = extractObject(value.text);
    if (nested && isReplyEnvelope(nested, schema, depth + 1)) return true;
  }
  return false;
}


function recordLike(value) {
  return isPlain(value)
    && typeof value.role === 'string' && ['user', 'assistant', 'system'].includes(value.role)
    && typeof value.id === 'string' && typeof value.text === 'string';
}


function signatureOnly(value) {
  const keys = Object.keys(value);
  if (!keys.length) return false;
  if (!keys.every(key => SIGNATURE.includes(key))) return false;
  if (keys.length === 1) {

    if (keys[0] === 'shouldReply') return value.shouldReply === false;

    if (keys[0] === 'mood') return isPlain(value.mood);
  }
  return true;
}


function signatureNames(source) {
  return new Set([...String(source).matchAll(SIGNATURE_RE)].map(m => m[1]));
}


function looksMalformedInternal(source) {
  const text = String(source);
  if (signatureNames(text).size >= 2) return true;
  if (/"shouldReply"\s*:\s*false/.test(text)) return true;
  const roles = (text.match(RECORD_ROLE_RE) || []).length;
  if (roles) {
    const fields = (text.match(RECORD_FIELD_RE) || []).length;
    const ids = (text.match(RECORD_ID_RE) || []).length;
    if (fields >= 2 || ids >= 1) return true;
  }
  return false;
}


function parseLoose(source) {
  const text = String(source ?? '');
  for (const candidate of [text, unescapeOnce(text)]) {
    try { return JSON.parse(candidate); } catch {            }
  }
  return undefined;
}


function matchEnd(text, start) {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth += 1;
    else if (ch === close) { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}


function verdictOf(source, schema, depth) {
  const value = parseLoose(source);
  if (value !== undefined) {
    if (isInternalRecordDump(source))
      return { internal: true, kind: 'record', texts: [], silent: false };
    if (Array.isArray(value) && value.length) {
      const items = value.filter(isPlain);
      if (items.length === value.length) {
        const envelopes = items.filter(item => isReplyEnvelope(item, schema, depth));
        const records = items.filter(item => recordLike(item));
        if (envelopes.length + records.length === items.length) {
          const texts = [];
          for (const item of envelopes) {
            if (item.shouldReply === false) continue;
            if (typeof item.text === 'string') texts.push(outboundText(item.text, schema, { depth: depth + 1 }));
          }
          return { internal: true, kind: 'array', texts: texts.filter(Boolean),
            silent: envelopes.some(item => item.shouldReply === false) };
        }
      }
    }
    if (isPlain(value)) {
      if (isReplyEnvelope(value, schema, depth)) {

        const silent = value.shouldReply === false;
        const inner = !silent && typeof value.text === 'string'
          ? outboundText(value.text, schema, { depth: depth + 1 }) : '';
        return { internal: true, kind: 'envelope', texts: inner ? [inner] : [], silent };
      }
      if (recordLike(value)) return { internal: true, kind: 'record', texts: [], silent: false };


      if (signatureOnly(value)) return { internal: true, kind: 'malformed', texts: [], silent: false };
    }
  }

  if (looksMalformedInternal(source)) return { internal: true, kind: 'malformed', texts: [], silent: false };
  return { internal: false, kind: '', texts: [], silent: false };
}


function scanSpans(text, schema, depth) {
  const spans = [];
  for (let i = 0; i < text.length && spans.length < MAX_SPANS; i += 1) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') continue;
    const end = matchEnd(text, i);
    const truncated = end < 0;
    const stop = truncated ? text.length - 1 : end;
    const span = { start: i, end: stop, source: text.slice(i, stop + 1), truncated };
    span.verdict = verdictOf(span.source, schema, depth);
    spans.push(span);


    if (!truncated && span.verdict.internal) i = stop;
  }
  return spans;
}


function internalRegions(text, schema, depth) {
  const spans = scanSpans(text, schema, depth);
  const internal = spans.filter(span => span.verdict.internal);
  if (!internal.length) return [];
  const byRoot = new Map();
  for (const node of internal) {

    let root = node;
    for (const span of spans) {
      if (span === node) continue;
      if (span.start <= root.start && span.end >= root.end) root = span;
    }
    const key = `${root.start}:${root.end}`;
    if (!byRoot.has(key)) byRoot.set(key, { start: root.start, end: root.end, texts: [], silent: false, kind: node.verdict.kind });
    const region = byRoot.get(key);
    region.texts.push(...node.verdict.texts);
    region.silent = region.silent || node.verdict.silent;
    if (node.verdict.kind !== 'malformed') region.kind = node.verdict.kind;
  }
  return [...byRoot.values()].sort((a, b) => a.start - b.start);
}


export function outboundText(text, schema = {}, { depth = 0 } = {}) {
  const raw = typeof text === 'string' ? text : String(text ?? '');
  if (!raw.trim()) return '';

  if (depth > 2) return raw.trim();


  const cleaned = cleanReplyText(raw);
  for (const candidate of cleaned === raw ? [raw] : [raw, cleaned]) {
    const base = candidate.trim();
    if (!base) continue;

    if (base.startsWith('"') && base.endsWith('"')) {
      try {
        const inner = JSON.parse(base);
        if (typeof inner === 'string' && inner.trim() && inner !== base)
          return outboundText(inner, schema, { depth: depth + 1 });
      } catch {                           }
    }
    const regions = internalRegions(base, schema, depth);
    if (regions.length) return rebuildText(base, regions);
  }
  return cleaned.trim();
}


function rebuildText(base, regions) {
  let out = '', cursor = 0;
  for (const region of regions) {
    out += base.slice(cursor, region.start);
    out += region.texts.filter(Boolean).join('\n');
    cursor = region.end + 1;
  }
  out += base.slice(cursor);

  out = out.replace(/```[a-zA-Z]*[ \t]*\r?\n?[ \t]*```/g, '');
  return out.trim();
}


export function sanitizeReplyText(text, schema = {}) {
  const raw = String(text ?? '');
  if (!raw.trim())
    return { text: raw, replyShape: false, emptied: false, reason: '', shouldReply: null };
  const regions = internalRegions(raw.trim(), schema, 0);
  if (!regions.length)
    return { text: raw, replyShape: false, emptied: false, reason: '', shouldReply: null };

  if (regions.some(region => region.silent))
    return { text: '', replyShape: true, emptied: true, reason: 'reply-shape-silent', shouldReply: false };
  const body = regions.map(region => region.texts.filter(Boolean).join('\n')).filter(Boolean).join('\n').trim();
  if (!body) {
    const envelope = regions.some(region => region.kind === 'envelope' || region.kind === 'array');
    return { text: '', replyShape: true, emptied: true,
      reason: envelope ? REPLY_SHAPE_REASON : 'reply-shape-json-malformed',
      shouldReply: envelope ? true : null };
  }
  return { text: body, replyShape: true, emptied: false, reason: '', shouldReply: true };
}
