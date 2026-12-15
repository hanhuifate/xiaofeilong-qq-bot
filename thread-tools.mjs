


import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { toolSetVersion } from './tool-loop.mjs';


export function readThreadTools(rolloutPath) {
  if (!rolloutPath) return null;
  const file = String(rolloutPath).replace(/^\\\\\?\\/, '');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { missing: true, names: [], error: 'ROLLOUT_UNREADABLE' }; }
  const end = text.indexOf('\n');
  let meta;
  try { meta = JSON.parse(end < 0 ? text : text.slice(0, end)); } catch { return { missing: true, names: [], error: 'ROLLOUT_META_INVALID' }; }
  const tools = meta?.payload?.dynamic_tools;
  if (!Array.isArray(tools)) return { missing: true, names: [], defs: {}, error: 'NO_DYNAMIC_TOOLS' };
  const names = [], defs = {};
  for (const tool of tools) {
    const name = String(tool?.name || '');
    if (!name) continue;
    names.push(name);


    defs[name] = JSON.stringify({ description: tool?.description || '', schema: tool?.inputSchema || null });
  }
  return { missing: false, names, defs };
}


export function checkThreadTools({ codexHome = '', sessions = {}, tools = [] } = {}) {
  const home = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const specs = tools.map(tool => (typeof tool === 'string' ? { name: tool } : tool)).filter(tool => tool?.name);
  const expected = [...new Set(specs.map(tool => String(tool.name)))];
  const expectedDefs = new Map(specs.map(tool => [String(tool.name),
    JSON.stringify({ description: tool.description || '', schema: tool.inputSchema || null })]));

  const version = toolSetVersion(specs);
  const threads = [];
  let db = null;
  try { db = new DatabaseSync(path.join(home, 'state_5.sqlite'), { readOnly: true }); } catch { db = null; }
  const lookup = chat => {
    const threadId = String(sessions?.[chat]?.threadId || '');
    if (!threadId || !db) return { threadId, rolloutPath: '' };
    try {
      const row = db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(threadId);
      return { threadId, rolloutPath: row?.rollout_path || '' };
    } catch { return { threadId, rolloutPath: '' }; }
  };
  try {
    for (const chat of Object.keys(sessions || {})) {
      const { threadId, rolloutPath } = lookup(chat);
      if (!threadId) continue;
      const read = readThreadTools(rolloutPath);

      const have = new Set(read?.names || []);
      const missing = expected.filter(name => !have.has(name));
      const extra = [...have].filter(name => !expected.includes(name));

      const outdated = expected.filter(name => have.has(name) && expectedDefs.has(name)
        && read.defs?.[name] !== undefined && read.defs[name] !== expectedDefs.get(name));

      const readable = !!read && !read.missing;
      threads.push({
        chat, threadId,
        toolSetVersion: String(sessions?.[chat]?.toolSetVersion || ''),
        stale: String(sessions?.[chat]?.toolSetVersion || '') !== version,
        count: have.size, expected: expected.length,
        missing: readable ? missing : [],
        extra: readable ? extra : [],
        outdated: readable ? outdated : [],
        state: readable ? (missing.length || extra.length || outdated.length ? 'stale' : 'ok') : 'unknown',
        error: read?.error || (read ? '' : 'NO_ROLLOUT_PATH')
      });
    }
  } finally {
    try { db?.close(); } catch {}
  }
  return {
    expected: expected.length,
    version,
    stale: threads.filter(t => t.state === 'stale').map(t => t.chat),
    unknown: threads.filter(t => t.state === 'unknown').map(t => t.chat),
    threads
  };
}
