import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const uuid = /^[a-f0-9-]{36}$/i;
const appPipe = /^\\\\\.\\pipe\\codex-app-tools-[a-f0-9-]{36}$/i;


export function captureSidebarContext(cfg, options = {}) {
  const env = options.env || process.env;
  if (!appPipe.test(env.CODEX_APP_TOOLS_PIPE_PATH || '') || !uuid.test(env.CODEX_THREAD_ID || '') ||
      !uuid.test(cfg.performance?.groupSidebarSectionId || '')) return false;
  const file = options.contextFile || path.join(root, 'data', 'sidebar-app-context.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify({ version: 1, pipePath: env.CODEX_APP_TOOLS_PIPE_PATH,
    callerThreadId: env.CODEX_THREAD_ID, sectionId: cfg.performance.groupSidebarSectionId }), { mode: 0o600 });
  fs.renameSync(temp, file);
  return true;
}

function discoverServer() {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-Process ChatGPT,Codex -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -Unique | ForEach-Object { $candidate=Join-Path (Split-Path $_) 'resources/plugins/openai-bundled/plugins/codex-app-tools/server.mjs'; if(Test-Path -LiteralPath $candidate){$candidate} } | Select-Object -First 1"],
    { windowsHide: true, timeout: 5000, encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout.trim() || !fs.existsSync(result.stdout.trim())) throw Error('APP_TOOLS_NOT_CONNECTED');
  return result.stdout.trim();
}

function discoverPipes() {
  try { return fs.readdirSync('\\\\.\\pipe\\').filter(name => /^codex-app-tools-[a-f0-9-]{36}$/i.test(name))
    .map(name => '\\\\.\\pipe\\' + name); } catch { return []; }
}


export function createSidebarOrganizer(cfg, update = () => {}, options = {}) {
  let serverPath;
  const env = options.env || process.env;
  const contextFile = options.contextFile || path.join(root, 'data', 'sidebar-app-context.json');
  captureSidebarContext(cfg, { env, contextFile });
  return async (chat, threadId) => {
    const sectionId = cfg.performance?.groupSidebarSectionId;
    if (!/^(?:private:)?\d+$/.test(String(chat)) || !uuid.test(threadId || '') || !uuid.test(sectionId || '')) return false;
    try {
      let saved = {};
      try { saved = JSON.parse(fs.readFileSync(contextFile, 'utf8')); } catch {                                          }
      const callerThreadId = uuid.test(env.CODEX_THREAD_ID || '') ? env.CODEX_THREAD_ID :
        saved.sectionId === sectionId && uuid.test(saved.callerThreadId || '') ? saved.callerThreadId : null;
      if (!callerThreadId) throw Error('APP_TOOLS_NOT_CONNECTED');
      const pipes = [...new Set([env.CODEX_APP_TOOLS_PIPE_PATH, saved.pipePath,
        ...(options.discoverPipes || discoverPipes)()].filter(value => appPipe.test(value || '')))];
      if (!pipes.length) throw Error('APP_TOOLS_NOT_CONNECTED');
      if (!serverPath || !fs.existsSync(serverPath)) {
        serverPath = (options.discoverServer || discoverServer)();
      }
      let moved = false;
      for (const pipePath of pipes.slice(0, 5)) {
        try {
          await (options.move || move)(serverPath, threadId, sectionId,
            { ...env, CODEX_APP_TOOLS_PIPE_PATH: pipePath, CODEX_THREAD_ID: callerThreadId });
          captureSidebarContext(cfg, { env: { CODEX_APP_TOOLS_PIPE_PATH: pipePath, CODEX_THREAD_ID: callerThreadId }, contextFile });
          moved = true; break;
        } catch {                                                                   }
      }
      if (!moved) throw Error('SIDEBAR_MOVE_FAILED');
      update({ lastSidebarError: null, lastOrganizedThreadId: threadId });
      return true;
    } catch (error) { update({ lastSidebarError: error.message === 'APP_TOOLS_NOT_CONNECTED' ? error.message : 'SIDEBAR_MOVE_FAILED' }); return false; }
  };
}

async function move(serverPath, threadId, sectionId, env) {
  if (!/^[a-f0-9-]{36}$/.test(threadId) || !/^[a-f0-9-]{36}$/.test(sectionId)) throw Error();
  const child = spawn(process.execPath, [serverPath], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map(); let next = 0, buffer = '';
  const fail = () => { for (const p of pending.values()) p.reject(Error('APP_TOOLS_OFFLINE')); pending.clear(); };
  child.once('error', fail); child.once('exit', fail); child.stdin.on('error', fail); child.stderr.resume();
  child.stdout.setEncoding('utf8'); child.stdout.on('data', data => {
    buffer += data; let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      let r; try { r = JSON.parse(line); } catch { continue; }
      const p = pending.get(r.id); if (!p) continue;
      pending.delete(r.id); r.error ? p.reject(Error('APP_TOOLS_FAILED')) : p.resolve(r.result);
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++next; pending.set(id, { resolve, reject }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const timeout = setTimeout(() => { fail(); child.kill(); }, 10000);
  try {
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'qq-sidebar-organizer', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const listing = await rpc('tools/call', { name: 'list_threads', arguments: { limit: 1 },
      _meta: { 'openai/threadId': env.CODEX_THREAD_ID } });
    const state = listing.content?.filter(x => x.type === 'text').map(x => { try { return JSON.parse(x.text); } catch { return null; } })
      .find(x => Array.isArray(x?.sections));
    if (listing.isError || !state?.sections.some(section => section.sectionId === sectionId)) throw Error('SIDEBAR_SECTION_NOT_FOUND');
    const result = await rpc('tools/call', { name: 'move_thread_to_sidebar_section', arguments: { threadId, sectionId },
      _meta: { 'openai/threadId': env.CODEX_THREAD_ID } });
    if (result.isError) throw Error('APP_TOOLS_MOVE_FAILED');
    const confirmation = result.content?.filter(x => x.type === 'text').some(x => {
      try { const value = JSON.parse(x.text); return value.threadId === threadId && value.sectionId === sectionId; } catch { return false; }
    });
    if (!confirmation) throw Error('APP_TOOLS_MOVE_UNCONFIRMED');
  } finally { clearTimeout(timeout); child.kill(); }
}
