


const ESCAPED = /\\["']/;


const LINEBREAK = /(?:^|[^\x00-\x7F])(?:(?:\\r\\n)|\\n)+(?:[^\x00-\x7F]|$)/u;

export function looksEscaped(text) {
  const raw = String(text ?? '');
  return ESCAPED.test(raw) || LINEBREAK.test(raw);
}


export function unescapeOnce(text, { minHits = 2 } = {}) {
  const raw = typeof text === 'string' ? text : String(text ?? '');
  const hits = raw.match(/\\["']/g);
  const quoted = !!hits && hits.length >= Math.max(1, minHits);
  if (!quoted && !LINEBREAK.test(raw)) return raw;
  return raw
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\');
}


const MARKUP = /<\/?(?:p|br|div|span|b|i|u|s|strong|em|del|ins|mark|small|sub|sup|ul|ol|li|dl|dt|dd|h[1-6]|blockquote|code|pre|hr|table|thead|tbody|tr|td|th|a)(?:\s+[a-z_:][-a-z0-9_:.]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*\s*\/?>/gi;
const BLOCK_BREAK = /<\/?(?:p|div|li|dd|dt|tr|h[1-6]|blockquote|pre)(?:\s+[a-z_:][-a-z0-9_:.]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*\s*\/?>|<br\b[^>]*\/?>/gi;
const ENTITIES = [[/&nbsp;/gi, ' '], [/&lt;/gi, '<'], [/&gt;/gi, '>'], [/&quot;/gi, '"'],
  [/&#0*39;/g, "'"], [/&apos;/gi, "'"], [/&amp;/gi, '&']];

export function stripMarkup(text) {
  let out = String(text ?? '');
  if (!out.includes('<') && !/&(?:nbsp|lt|gt|quot|amp|apos|#0*39);/i.test(out)) return out;
  out = out.replace(BLOCK_BREAK, '\n').replace(MARKUP, '');
  for (const [pattern, value] of ENTITIES) out = out.replace(pattern, value);

  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{2,}/g, '\n').trim();
}

export function cleanReplyText(text) {
  return stripMarkup(unescapeOnce(text, { minHits: 1 }));
}
