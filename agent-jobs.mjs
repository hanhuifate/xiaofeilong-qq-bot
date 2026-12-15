


import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {codexExecutable} from './runtime.mjs';


export const AGENT_LIMITS = {
  maxRunning: 1,
  perDay: 6,
  timeoutMs: 45 * 60_000,
  maxTaskChars: 4000,
  maxSayChars: 2000,
  tailLines: 6,
  sandbox: 'workspace-write'
};


export function agentJobPulseState(job, {entryCount = 0} = {}) {
  if (!job) return '';
  const status = String(job.status || '');
  if (status === 'done') return 'completed';
  if (['failed', 'timeout', 'lost'].includes(status)) return 'failed';
  if (status === 'cancelled') return 'cancelled';
  if (status !== 'running') return '';
  const count = Math.max(0, Number(entryCount) || 0);
  return count ? `progress:${count}` : 'started';
}


export function agentJobPulseText(job, {entryCount = 0, commands = []} = {}) {
  if (!job) return '';
  const status = String(job.status || '');
  const title = String(job.title || '').trim().slice(0, 32);
  const label = title ? `「${title}」` : '这件事';
  if (status === 'done') {
    const summary = String(job.last_text || '').trim().replace(/\s+/g, ' ');
    return `${label}做完了。${summary ? summary.slice(0, 420) : '结论已经在后台记录里。'}`;
  }
  if (['failed', 'timeout', 'lost'].includes(status)) {
    const reason = status === 'timeout' ? '超时了' : status === 'lost' ? '后台进程不见了' : '没做成';
    return `${label}${reason}。${String(job.error || '').trim().slice(0, 180) || '这次没有可用的结果。'}`;
  }
  if (status === 'cancelled') return `${label}已经叫停，没跑完的部分不算数。`;
  if (status === 'running') {
    const count = Math.max(0, Number(entryCount) || 0);
    const command = String(commands.at(-1) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (command) return `${label}还在做，${agentMilestone(command)}。`;
    return count ? `${label}还在做，已经有 ${count} 步留下记录。` : `${label}还在做，暂时没卡住。`;
  }
  return '';
}


function agentMilestone(command) {
  const text = String(command || '');
  if (/(?:^|[\s/\\])(?:node\s+--test|pytest|python\s+-m\s+pytest)(?:\s|$)/i.test(text)) {
    return '刚跑完一轮测试，正在看结果';
  }
  if (/\b(?:rg|grep|findstr)\b/i.test(text)) return '刚翻完一轮代码和日志';
  if (/\b(?:git\s+(?:diff|status|show|log))\b/i.test(text)) return '刚核对过改动';
  if (/\b(?:Get-Content|Select-String|Get-ChildItem|read_file|list_directory)\b/i.test(text)) {
    return '刚核对完现场记录';
  }
  if (/\b(?:apply_patch|write_file|edit_block|Set-Content|Out-File)\b/i.test(text)) {
    return '刚整理完一处修改';
  }
  return '刚完成了一步检查';
}


function norm(p) {
  const abs = path.resolve(String(p || ''));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function inside(root, target) {
  const r = norm(root);
  const t = norm(target);
  return t === r || t.startsWith(r + path.sep);
}

function dayStart(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}


function clean(text, limit) {
  const s = String(text ?? '').replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  return s.length > limit ? s.slice(0, limit) + '…' : s;
}

export class AgentJobs {
  constructor({db = null, root, exe = '', limits = {}, spawnImpl = spawn, now = () => Date.now()} = {}) {
    if (!db) throw new Error('AGENT_STORAGE_UNAVAILABLE');
    if (!root) throw new Error('AGENT_ROOT_REQUIRED');
    this.db = db;
    this.root = path.resolve(root);
    this.exe = exe || '';
    this.limits = {...AGENT_LIMITS, ...limits};
    this.spawnImpl = spawnImpl;
    this.now = now;
    this.logDir = path.join(this.root, 'data', 'agent-logs');
    this.live = new Map();
    this.ensure();
  }

  ensure() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_jobs(
        id TEXT PRIMARY KEY,
        chat TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        task TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        sandbox TEXT NOT NULL DEFAULT 'workspace-write',
        status TEXT NOT NULL DEFAULT 'running',
        pid INTEGER NOT NULL DEFAULT 0,
        thread TEXT NOT NULL DEFAULT '',
        exit_code INTEGER,
        error TEXT NOT NULL DEFAULT '',
        turns INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL DEFAULT 0,
        last_text TEXT NOT NULL DEFAULT '',
        log_path TEXT NOT NULL DEFAULT '',
        notified_at INTEGER NOT NULL DEFAULT 0,
        pulse_enabled INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS agent_jobs_by_chat ON agent_jobs(chat, started_at DESC);
    `);
    const columns = this.db.prepare('PRAGMA table_info(agent_jobs)').all().map(row => row.name);
    if (!columns.includes('notified_at')) {
      this.db.exec('ALTER TABLE agent_jobs ADD COLUMN notified_at INTEGER NOT NULL DEFAULT 0');
    }
    if (!columns.includes('pulse_enabled')) {

      this.db.exec('ALTER TABLE agent_jobs ADD COLUMN pulse_enabled INTEGER NOT NULL DEFAULT 0');
    }
    fs.mkdirSync(this.logDir, {recursive: true});
  }


  executable() {
    if (this.exe && fs.existsSync(this.exe)) return this.exe;
    return codexExecutable(this.exe);
  }

  row(id) {
    return this.db.prepare('SELECT * FROM agent_jobs WHERE id=?').get(String(id)) || null;
  }

  view(row) {
    if (!row) return null;
    return {
      id: row.id,
      status: row.status,
      title: row.title,
      task: row.task,
      sandbox: row.sandbox,
      running: row.status === 'running',
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      endedAt: row.ended_at || 0,
      exitCode: row.exit_code,
      error: row.error || '',
      turns: row.turns,
      thread: row.thread || '',
      lastText: row.last_text || '',
      logPath: row.log_path || ''
    };
  }


  todayCount() {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM agent_jobs WHERE started_at>=?').get(dayStart(this.now()));
    return Number(row?.n || 0);
  }

  runningCount() {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM agent_jobs WHERE status='running'").get();
    return Number(row?.n || 0);
  }


  start({task, chat = '', actor = '', title = '', workdir = '', sandbox = ''} = {}) {
    const text = clean(task, this.limits.maxTaskChars);
    if (text.length < 8) return {ok: false, code: 'AGENT_TASK_TOO_SHORT'};
    const mode = String(sandbox || this.limits.sandbox);
    if (!['read-only', 'workspace-write'].includes(mode)) return {ok: false, code: 'AGENT_SANDBOX_NOT_ALLOWED'};
    const cwd = workdir ? path.resolve(this.root, String(workdir)) : this.root;
    if (!inside(this.root, cwd)) return {ok: false, code: 'AGENT_WORKDIR_OUTSIDE_ROOT'};
    if (!fs.existsSync(cwd)) return {ok: false, code: 'AGENT_WORKDIR_MISSING'};
    if (this.runningCount() >= this.limits.maxRunning) return {ok: false, code: 'AGENT_BUSY'};
    if (this.todayCount() >= this.limits.perDay) return {ok: false, code: 'AGENT_DAILY_LIMIT', detail: {perDay: this.limits.perDay}};

    let exe;
    try { exe = this.executable(); } catch (error) { return {ok: false, code: String(error?.message || 'CODEX_EXECUTABLE_MISSING')}; }

    const at = this.now();
    const id = `ag-${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const logPath = path.join(this.logDir, `${id}.jsonl`);
    this.db.prepare(`INSERT INTO agent_jobs(id,chat,actor,title,task,cwd,sandbox,status,started_at,updated_at,log_path,pulse_enabled)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,1)`)
      .run(id, String(chat), String(actor), clean(title, 80), text, cwd, mode, 'running', at, at, logPath);

    this.#launch({id, exe, cwd, sandbox: mode, task: text, logPath, resume: false});
    return {ok: true, job: this.view(this.row(id))};
  }


  say({id, text, chat = ''} = {}) {
    const row = this.row(id);
    if (!row) return {ok: false, code: 'AGENT_JOB_NOT_FOUND'};
    if (chat && row.chat !== String(chat)) return {ok: false, code: 'AGENT_JOB_NOT_FOUND'};
    if (row.status === 'running') return {ok: false, code: 'AGENT_STILL_RUNNING'};
    if (!row.thread) return {ok: false, code: 'AGENT_THREAD_MISSING'};
    if (Number(row.turns || 0) >= this.limits.maxTurns) return {ok: false, code: 'AGENT_TURN_LIMIT'};
    const body = clean(text, this.limits.maxSayChars);
    if (body.length < 2) return {ok: false, code: 'AGENT_TASK_TOO_SHORT'};
    if (this.runningCount() >= this.limits.maxRunning) return {ok: false, code: 'AGENT_BUSY'};

    let exe;
    try { exe = this.executable(); } catch (error) { return {ok: false, code: String(error?.message || 'CODEX_EXECUTABLE_MISSING')}; }

    const at = this.now();
    this.db.prepare("UPDATE agent_jobs SET status='running',updated_at=?,error='' WHERE id=?").run(at, row.id);
    this.#launch({id: row.id, exe, cwd: row.cwd || this.root, sandbox: row.sandbox, task: body, logPath: row.log_path || path.join(this.logDir, `${row.id}.jsonl`), resume: row.thread});
    return {ok: true, job: this.view(this.row(row.id))};
  }

  status({id = '', chat = ''} = {}) {
    this.tick();
    const row = id
      ? this.row(id)
      : this.db.prepare('SELECT * FROM agent_jobs WHERE chat=? ORDER BY started_at DESC LIMIT 1').get(String(chat));
    if (!row) return {ok: false, code: 'AGENT_JOB_NOT_FOUND'};

    if (chat && row.chat !== String(chat)) return {ok: false, code: 'AGENT_JOB_NOT_FOUND'};
    return {ok: true, job: this.view(row), tail: this.tail(row)};
  }

  list({chat = '', limit = 5} = {}) {
    this.tick();
    const n = Math.max(1, Math.min(20, Number(limit) || 5));
    const rows = chat
      ? this.db.prepare('SELECT * FROM agent_jobs WHERE chat=? ORDER BY started_at DESC LIMIT ?').all(String(chat), n)
      : this.db.prepare('SELECT * FROM agent_jobs ORDER BY started_at DESC LIMIT ?').all(n);
    return rows.map(row => this.view(row));
  }

  cancel({id, chat = '', reason = 'AGENT_CANCELLED'} = {}) {
    const row = this.row(id);
    if (!row) return {ok: false, code: 'AGENT_JOB_NOT_FOUND'};
    if (chat && row.chat !== String(chat)) return {ok: false, code: 'AGENT_JOB_NOT_FOUND'};
    if (row.status !== 'running') return {ok: true, job: this.view(row), notice: '这条已经不在跑了。'};
    this.#kill(row);
    const at = this.now();
    this.db.prepare("UPDATE agent_jobs SET status='cancelled',error=?,updated_at=?,ended_at=? WHERE id=?")
      .run(String(reason), at, at, row.id);
    return {ok: true, job: this.view(this.row(row.id))};
  }


  tick() {
    const at = this.now();
    const rows = this.db.prepare("SELECT * FROM agent_jobs WHERE status='running'").all();
    for (const row of rows) {
      if (at - Number(row.started_at) > this.limits.timeoutMs) {
        this.#kill(row);
        this.db.prepare("UPDATE agent_jobs SET status='timeout',error=?,updated_at=?,ended_at=? WHERE id=?")
          .run('AGENT_TIMEOUT', at, at, row.id);
        continue;
      }
      if (Number(row.pid) && !this.live.has(row.id) && !alive(row.pid)) {

        this.db.prepare("UPDATE agent_jobs SET status='lost',error=?,updated_at=?,ended_at=? WHERE id=?")
          .run('AGENT_PROCESS_GONE', at, at, row.id);
      }
    }
  }


  waitForUser(id, chat = '') {
    const row = this.row(id);
    if (!row || row.status !== 'running' || (chat && row.chat !== String(chat))) {
      return {ok: false, code: 'AGENT_WAIT_NOT_AVAILABLE'};
    }
    const at = this.now();
    this.db.prepare('UPDATE agent_jobs SET updated_at=? WHERE id=?').run(at, row.id);
    return {ok: true, job: this.view(this.row(row.id))};
  }

  stats() {
    const row = this.db.prepare(`SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) AS running,
        SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done,
        SUM(CASE WHEN status IN ('failed','timeout','lost') THEN 1 ELSE 0 END) AS failed
      FROM agent_jobs`).get() || {};
    return {total: Number(row.total || 0), running: Number(row.running || 0), done: Number(row.done || 0), failed: Number(row.failed || 0), today: this.todayCount(), perDay: this.limits.perDay};
  }


  tail(row) {
    if (!row?.log_path || !fs.existsSync(row.log_path)) return [];
    let text = '';
    try { text = fs.readFileSync(row.log_path, 'utf8'); } catch { return []; }
    const lines = text.split('\n').filter(Boolean).slice(-40);
    const out = [];
    for (const line of lines) {
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      const item = ev.item || {};
      if (ev.type === 'item.completed' && item.type === 'agent_message' && item.text) out.push({kind: 'say', text: clean(item.text, 400)});
      else if (ev.type === 'item.completed' && item.type === 'command_execution') out.push({kind: 'run', text: clean(item.command || '', 160), status: item.status || ''});
      else if (ev.type === 'item.completed' && item.type === 'reasoning') out.push({kind: 'think', text: clean(item.text || '', 200)});
      else if (ev.type === 'turn.failed' || ev.type === 'error') out.push({kind: 'error', text: clean(ev.message || ev.error?.message || JSON.stringify(ev).slice(0, 200), 200)});
    }
    return out.slice(-Math.max(1, Number(this.limits.tailLines) || 6));
  }


  pulseRows() {
    return this.db.prepare(`SELECT * FROM agent_jobs
      WHERE pulse_enabled=1 AND chat<>'' AND (status='running' OR (notified_at=0 AND
        status IN ('done','failed','timeout','lost','cancelled')))
      ORDER BY started_at LIMIT 20`).all();
  }

  markNotified(id, at = this.now()) {
    return this.db.prepare('UPDATE agent_jobs SET notified_at=? WHERE id=?').run(at, String(id)).changes > 0;
  }


  progress(row) {
    if (!row || row.status !== 'running') return {entryCount: 0, commands: []};
    const tail = this.tail({...row, log_path: row.log_path});
    const runs = tail.filter(item => item.kind === 'run' && item.status === 'completed');
    return {entryCount: runs.length, commands: runs.map(item => item.text)};
  }

  #launch({id, exe, cwd, sandbox, task, logPath, resume}) {
    const args = resume

      ? ['exec', 'resume', String(resume), '--json', '--skip-git-repo-check', '-']
      : ['exec', '--json', '--skip-git-repo-check', '-s', sandbox, '-C', cwd, '-'];
    let child;
    try {
      child = this.spawnImpl(exe, args, {
        cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {...process.env, NO_COLOR: '1'}
      });
    } catch (error) {
      this.#finish(id, {status: 'failed', error: String(error?.message || error).slice(0, 200), code: -1});
      return;
    }
    try {
      const stream = fs.createWriteStream(logPath, {flags: 'a'});
      let buffered = '';
      const consume = chunk => {
        buffered += chunk.toString('utf8');
        let idx;
        while ((idx = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, idx).trim();
          buffered = buffered.slice(idx + 1);
          if (line) this.#event(id, line);
        }
      };
      child.stdout?.on('data', chunk => { stream.write(chunk); consume(chunk); });
      child.stderr?.on('data', () => {                       });
      child.on('error', error => this.#finish(id, {status: 'failed', error: String(error?.message || error).slice(0, 200), code: -1}));
      child.on('close', code => {
        if (buffered.trim()) this.#event(id, buffered.trim());
        stream.end();
        const cur = this.row(id);

        if (cur && ['cancelled', 'timeout'].includes(cur.status)) return;
        this.#finish(id, {status: Number(code) === 0 ? 'done' : 'failed', code, error: Number(code) === 0 ? '' : `AGENT_EXIT_${code}`});
      });
      child.stdin?.on('error', () => {                           });
      child.stdin?.end(task);
    } catch (error) {
      this.#finish(id, {status: 'failed', error: String(error?.message || error).slice(0, 200), code: -1});
      return;
    }
    this.live.set(id, child);
    const at = this.now();
    this.db.prepare('UPDATE agent_jobs SET pid=?,updated_at=?,turns=turns+1 WHERE id=?').run(Number(child.pid) || 0, at, id);
  }


  #event(id, line) {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    const at = this.now();
    if (ev.type === 'thread.started' && ev.thread_id) {
      this.db.prepare('UPDATE agent_jobs SET thread=?,updated_at=? WHERE id=?').run(String(ev.thread_id), at, id);
      return;
    }
    const item = ev.item || {};
    if (ev.type === 'item.completed' && item.type === 'agent_message' && item.text) {
      this.db.prepare('UPDATE agent_jobs SET last_text=?,updated_at=? WHERE id=?').run(clean(item.text, 4000), at, id);
      return;
    }
    if (ev.type === 'error' || ev.type === 'turn.failed') {
      const message = ev.message || ev.error?.message || 'AGENT_TURN_FAILED';
      this.db.prepare('UPDATE agent_jobs SET error=?,updated_at=? WHERE id=?').run(clean(message, 300), at, id);
    }
  }

  #finish(id, {status, code = null, error = ''} = {}) {
    this.live.delete(id);
    const at = this.now();
    this.db.prepare('UPDATE agent_jobs SET status=?,exit_code=?,error=?,updated_at=?,ended_at=?,pid=0 WHERE id=?')
      .run(String(status || 'failed'), code, String(error || '').slice(0, 300), at, at, id);
  }

  #kill(row) {
    const child = this.live.get(row.id);
    try { child?.kill(); } catch {            }
    const pid = Number(row.pid);
    if (!pid) return;
    try {

      const k = spawn(process.platform === 'win32' ? 'taskkill' : 'kill',
        process.platform === 'win32' ? ['/PID', String(pid), '/T', '/F'] : ['-9', String(pid)],
        {windowsHide: true, stdio: 'ignore'});
      k.on('error', () => {});
    } catch {                            }
  }
}

function alive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export default AgentJobs;
