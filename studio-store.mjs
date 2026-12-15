


import {randomUUID, createHash} from 'node:crypto';


export const STUDIO_STATES = [
  'idea', 'proposed', 'approved', 'briefing', 'producing', 'reviewing', 'revising',
  'rendering', 'final_review', 'publish_ready',
  'uploading', 'submitted', 'published',

  'review_rejected', 'upload_uncertain', 'rejected',

  'cancelled', 'expired', 'failed', 'interrupted'
];


export const TRANSITIONS = {
  idea: ['proposed', 'cancelled'],
  proposed: ['approved', 'cancelled', 'expired', 'failed'],
  approved: ['briefing', 'cancelled', 'failed', 'interrupted'],
  briefing: ['producing', 'cancelled', 'failed', 'interrupted'],

  producing: ['rendering', 'cancelled', 'failed', 'interrupted'],


  reviewing: ['revising', 'final_review', 'review_rejected', 'cancelled', 'failed', 'interrupted'],

  revising: ['producing', 'cancelled', 'failed', 'interrupted'],


  rendering: ['reviewing', 'revising', 'cancelled', 'failed', 'interrupted'],
  final_review: ['publish_ready', 'review_rejected', 'cancelled', 'failed', 'interrupted'],
  publish_ready: ['uploading', 'cancelled', 'expired'],

  uploading: ['submitted', 'upload_uncertain'],
  submitted: ['published', 'rejected', 'upload_uncertain'],

  upload_uncertain: ['submitted', 'published', 'rejected', 'cancelled'],


  interrupted: ['approved', 'briefing', 'producing', 'rendering', 'reviewing', 'revising', 'final_review'],


  review_rejected: ['reviewing', 'cancelled'],
  published: [], rejected: [], cancelled: [], expired: [], failed: []
};


export const TERMINAL = new Set(['published', 'rejected', 'review_rejected', 'cancelled', 'expired', 'failed']);


export const AWAITING_DECISION = new Set(['review_rejected']);


export const WORK_STATES = STUDIO_STATES.filter(s => !TERMINAL.has(s) && s !== 'idea');


export const ASSET_SOURCES = ['self_render', 'self_draw', 'self_sing', 'gallery_own', 'bili_frame', 'builtin_music'];


export const ASSET_BASIS = ['self_authored', 'owner_approved_use', 'license_clear', 'platform_terms', 'unknown'];


export const PUBLISH_OK_BASIS = new Set(['self_authored', 'license_clear']);


export const RUN_KINDS = ['propose', 'brief', 'model_pick', 'review', 'revise', 'render', 'cover',
  'publish_prep',


  'craft'];


const DEFAULT_PUBLISHABLE = {bili_frame: 0};


const COLUMNS = {
  idea: 'idea', brief: 'brief', plan: 'plan_json', title: 'title', desc: 'desc_text', tags: 'tags_json',
  videoPath: 'video_path', videoBytes: 'video_bytes', durationS: 'duration_s',
  coverPath: 'cover_path', coverPath43: 'cover_path_43', renderHash: 'render_hash',
  approvalId: 'approval_id', publishTicket: 'publish_ticket', bv: 'bv',


  autonomyTaskId: 'autonomy_task_id', approvedBy: 'approved_by', approvedAt: 'approved_at',
  cost: 'cost_json', meta: 'meta_json', deadlineAt: 'deadline_at',
  reviewRounds: 'review_rounds', attempts: 'attempts',
  paused: 'paused', pausedAt: 'paused_at',
  titleOptions: 'title_options_json', reviewNotes: 'review_notes_json',
  errorCode: 'error_code', errorText: 'error_text'
};


const PLAIN_FIELDS = new Set(['reviewRounds', 'attempts', 'deadlineAt', 'paused', 'pausedAt',
  'videoBytes', 'durationS', 'approvedAt']);
const TEXT_FIELDS = new Set(['idea', 'brief', 'title', 'desc', 'videoPath', 'coverPath', 'coverPath43',
  'renderHash', 'approvalId', 'publishTicket', 'bv', 'errorCode', 'errorText',


  'autonomyTaskId', 'approvedBy']);

const json = value => JSON.stringify(value === undefined ? null : value);
const parse = (text, fallback) => {
  if (!text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
};

export function ideaHash(idea) {
  return createHash('sha256')
    .update(String(idea || '').trim().replace(/\s+/g, ' ').toLowerCase())
    .digest('hex').slice(0, 32);
}

export class StudioStore {


  constructor(db, {now = () => Date.now()} = {}) {
    if (!db) throw Error('STUDIO_STORE_NO_DB');
    this.db = db;
    this.now = now;
    this.ready = false;
  }

  ensure() {
    if (this.ready) return this;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS studio_jobs(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'video',
        state TEXT NOT NULL, idea TEXT NOT NULL DEFAULT '', idea_hash TEXT NOT NULL DEFAULT '',
        brief TEXT NOT NULL DEFAULT '', plan_json TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '', desc_text TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
        video_path TEXT NOT NULL DEFAULT '', video_bytes INTEGER NOT NULL DEFAULT 0, duration_s REAL NOT NULL DEFAULT 0,
        cover_path TEXT NOT NULL DEFAULT '', cover_path_43 TEXT NOT NULL DEFAULT '', render_hash TEXT NOT NULL DEFAULT '',
        owner_chat TEXT NOT NULL DEFAULT '', approval_id TEXT NOT NULL DEFAULT '', publish_ticket TEXT NOT NULL DEFAULT '',
        bv TEXT NOT NULL DEFAULT '', cost_json TEXT NOT NULL DEFAULT '{}', meta_json TEXT NOT NULL DEFAULT '{}',
        autonomy_task_id TEXT NOT NULL DEFAULT '', approved_by TEXT NOT NULL DEFAULT '', approved_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        deadline_at INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0, review_rounds INTEGER NOT NULL DEFAULT 0,
        error_code TEXT NOT NULL DEFAULT '', error_text TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS studio_jobs_state ON studio_jobs(state,updated_at DESC);
      CREATE INDEX IF NOT EXISTS studio_jobs_idea ON studio_jobs(idea_hash,created_at DESC);

      CREATE TABLE IF NOT EXISTS studio_steps(
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, seq INTEGER NOT NULL, name TEXT NOT NULL,
        state TEXT NOT NULL, input_hash TEXT NOT NULL DEFAULT '', output_json TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL DEFAULT 0,
        UNIQUE(job_id,name)
      );
      CREATE INDEX IF NOT EXISTS studio_steps_job ON studio_steps(job_id,seq);

      CREATE TABLE IF NOT EXISTS studio_assets(
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL,
        path TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL, origin_url TEXT NOT NULL DEFAULT '', bvid TEXT NOT NULL DEFAULT '',
        at_s REAL NOT NULL DEFAULT 0, license TEXT NOT NULL DEFAULT '', publishable INTEGER NOT NULL DEFAULT 1,
        degraded_from TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS studio_assets_job ON studio_assets(job_id,role);

      CREATE TABLE IF NOT EXISTS studio_approvals(
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, kind TEXT NOT NULL,
        nonce TEXT NOT NULL, state TEXT NOT NULL,
        owner_chat TEXT NOT NULL DEFAULT '', request_message_id TEXT NOT NULL DEFAULT '',
        request_text TEXT NOT NULL DEFAULT '', reply_text TEXT NOT NULL DEFAULT '',
        requested_at INTEGER NOT NULL, decided_at INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL,
        consumed_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS studio_approvals_open
        ON studio_approvals(job_id,kind) WHERE state='pending';

      CREATE TABLE IF NOT EXISTS studio_model_choices(
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, step TEXT NOT NULL,
        model TEXT NOT NULL, scorer TEXT NOT NULL, score REAL NOT NULL,
        inputs_json TEXT NOT NULL, components_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS studio_choices_job ON studio_model_choices(job_id,created_at DESC);

      CREATE TABLE IF NOT EXISTS studio_events(
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, at INTEGER NOT NULL,
        kind TEXT NOT NULL, data_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS studio_events_job ON studio_events(job_id,at);

      CREATE TABLE IF NOT EXISTS studio_uploads(
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, render_hash TEXT NOT NULL,
        state TEXT NOT NULL, bv TEXT NOT NULL DEFAULT '', submit_clicked INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(render_hash)
      );

      /*
       * 每次模型调用一行。存在的理由是"花了多少"必须能被独立核对：
       * 状态表里只有一个总数，看不出哪一步贵、哪一步在重试、有没有白花钱。
       *
       * usage 字段允许为空 —— 网关不报 usage 时就是未知。这里**不写 0 冒充**，
       * 于是"这条 run 没花 token"和"这条 run 没报 token"在数据上是两回事。
       * 同样不写"剩余额度"：网关没有余额接口，算了也是假的。
       */
      CREATE TABLE IF NOT EXISTS studio_runs(
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, kind TEXT NOT NULL, step TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT 'running', error_code TEXT NOT NULL DEFAULT '', error_text TEXT NOT NULL DEFAULT '',
        input_chars INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0, usage_known INTEGER NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0, cost_known INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL DEFAULT 0, elapsed_ms INTEGER NOT NULL DEFAULT 0,
        data_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS studio_runs_job ON studio_runs(job_id,started_at);

      /* 暂停/取消指令。pause() 写这里、worker 每轮读一次，
         这样"她在群里说一句停下"不需要继续动 job 的状态机。 */
      CREATE TABLE IF NOT EXISTS studio_controls(
        job_id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0, paused_at INTEGER NOT NULL DEFAULT 0,
        paused_by TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL
      );
    `);


    const jobColumns = this.db.prepare('PRAGMA table_info(studio_jobs)').all().map(x => x.name);
    for (const [name, def] of [
      ['paused', 'INTEGER NOT NULL DEFAULT 0'],
      ['paused_at', 'INTEGER NOT NULL DEFAULT 0'],
      ['title_options_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['review_notes_json', "TEXT NOT NULL DEFAULT '[]'"],

      ['autonomy_task_id', "TEXT NOT NULL DEFAULT ''"],
      ['approved_by', "TEXT NOT NULL DEFAULT ''"],
      ['approved_at', 'INTEGER NOT NULL DEFAULT 0']
    ]) {
      if (jobColumns.length && !jobColumns.includes(name)) {
        this.db.exec(`ALTER TABLE studio_jobs ADD COLUMN ${name} ${def}`);
      }
    }
    const assetColumns = this.db.prepare('PRAGMA table_info(studio_assets)').all().map(x => x.name);
    for (const [name, def] of [

      ['basis', "TEXT NOT NULL DEFAULT 'unknown'"],

      ['usable', 'INTEGER NOT NULL DEFAULT 1'],
      ['usable_note', "TEXT NOT NULL DEFAULT ''"],

      ['consent_ref', "TEXT NOT NULL DEFAULT ''"],
      ['approved_at', 'INTEGER NOT NULL DEFAULT 0']
    ]) {
      if (assetColumns.length && !assetColumns.includes(name)) {
        this.db.exec(`ALTER TABLE studio_assets ADD COLUMN ${name} ${def}`);
      }
    }
    this.ready = true;
    return this;
  }

  #row(row) {
    if (!row) return null;
    return {
      id: row.id, kind: row.kind, state: row.state,
      idea: row.idea, ideaHash: row.idea_hash, brief: row.brief,
      plan: parse(row.plan_json, null),
      title: row.title, desc: row.desc_text, tags: parse(row.tags_json, []),
      videoPath: row.video_path, videoBytes: row.video_bytes, durationS: row.duration_s,
      coverPath: row.cover_path, coverPath43: row.cover_path_43, renderHash: row.render_hash,
      ownerChat: row.owner_chat, approvalId: row.approval_id, publishTicket: row.publish_ticket,
      bv: row.bv, cost: parse(row.cost_json, {}), meta: parse(row.meta_json, {}),

      autonomyTaskId: row.autonomy_task_id || '', approvedBy: row.approved_by || '',
      approvedAt: row.approved_at || 0,
      createdAt: row.created_at, updatedAt: row.updated_at,
      deadlineAt: row.deadline_at, leaseUntil: row.lease_until,
      attempts: row.attempts, reviewRounds: row.review_rounds,
      paused: !!row.paused, pausedAt: row.paused_at,
      titleOptions: parse(row.title_options_json, []),
      reviewNotes: parse(row.review_notes_json, []),
      errorCode: row.error_code, errorText: row.error_text
    };
  }

  create({idea = '', ownerChat = '', kind = 'video', meta = {}, deadlineAt = 0} = {}) {
    this.ensure();
    const at = this.now();
    const id = randomUUID();
    this.db.prepare(`INSERT INTO studio_jobs(id,kind,state,idea,idea_hash,owner_chat,meta_json,created_at,updated_at,deadline_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, kind, 'idea', String(idea), ideaHash(idea),
      String(ownerChat), json(meta), at, at, Number(deadlineAt) || 0);
    this.event(id, 'created', {idea: String(idea).slice(0, 200)});
    return this.get(id);
  }

  get(id) {
    this.ensure();
    return this.#row(this.db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(String(id)));
  }

  byIdeaHash(hash, sinceMs = 0) {
    this.ensure();
    const row = this.db.prepare('SELECT * FROM studio_jobs WHERE idea_hash=? AND created_at>=? ORDER BY created_at DESC LIMIT 1')
      .get(String(hash), Number(sinceMs) || 0);
    return this.#row(row);
  }

  list({state = null, limit = 20, sinceMs = 0} = {}) {
    this.ensure();
    const cap = Math.max(1, Math.min(200, Number(limit) || 20));
    const rows = state
      ? this.db.prepare('SELECT * FROM studio_jobs WHERE state=? AND created_at>=? ORDER BY created_at DESC LIMIT ?').all(String(state), Number(sinceMs) || 0, cap)
      : this.db.prepare('SELECT * FROM studio_jobs WHERE created_at>=? ORDER BY created_at DESC LIMIT ?').all(Number(sinceMs) || 0, cap);
    return rows.map(r => this.#row(r));
  }

  active() {
    this.ensure();
    const marks = STUDIO_STATES.filter(s => !TERMINAL.has(s) && s !== 'idea');
    const holes = marks.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM studio_jobs WHERE state IN (${holes}) ORDER BY updated_at DESC`).all(...marks)
      .map(r => this.#row(r));
  }


  transition(id, from, to, patch = {}) {
    this.ensure();
    const allowed = TRANSITIONS[from];
    if (!allowed) return {ok: false, code: 'STUDIO_STATE_UNKNOWN', from, to};
    if (!allowed.includes(to)) return {ok: false, code: 'STUDIO_TRANSITION_ILLEGAL', from, to};


    const r = this.#writeFields(id, from, {...patch, __to: to});
    if (!r.ok) return {ok: false, code: r.code, from, to, current: r.current};
    this.event(id, 'transition', {from, to, ...(patch.errorCode ? {code: patch.errorCode} : {})});
    return {ok: true, from, to, job: r.job};
  }


  patch(id, patch = {}) {
    this.ensure();
    const job = this.get(id);
    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND'};
    return this.#writeFields(id, job.state, patch);
  }


  #writeFields(id, from, patch = {}) {
    const at = this.now();
    const fields = [];
    const values = [];
    for (const [key, column] of Object.entries(COLUMNS)) {
      if (!(key in patch)) continue;
      fields.push(`${column}=?`);
      values.push(PLAIN_FIELDS.has(key) ? Number(patch[key]) || 0
        : (TEXT_FIELDS.has(key) ? String(patch[key] ?? '') : json(patch[key])));
    }

    if ('__to' in patch) {
      fields.push('state=?');
      values.push(String(patch.__to));

      if (TERMINAL.has(String(patch.__to))) { fields.push('lease_until=?'); values.push(0); }
    }
    if (!fields.length) return {ok: true, job: this.get(id)};
    fields.push('updated_at=?');
    values.push(at);
    const result = this.db.prepare(`UPDATE studio_jobs SET ${fields.join(',')} WHERE id=? AND state=?`)
      .run(...values, String(id), String(from));
    if (result.changes !== 1) {
      const current = this.get(id);
      return {ok: false, code: 'STUDIO_STATE_CONFLICT', from, current: current?.state || null};
    }
    return {ok: true, job: this.get(id)};
  }


  lease(id, ms = 120000) {
    this.ensure();
    const at = this.now();
    const until = at + Math.max(1000, Number(ms) || 120000);
    const result = this.db.prepare('UPDATE studio_jobs SET lease_until=? WHERE id=? AND lease_until<?')
      .run(until, String(id), at);
    return {ok: result.changes === 1, until};
  }

  release(id) {
    this.ensure();
    this.db.prepare('UPDATE studio_jobs SET lease_until=0 WHERE id=?').run(String(id));
  }


  renew(id, ms = 120000) {
    this.ensure();
    const at = this.now();
    const until = at + Math.max(1000, Number(ms) || 120000);
    const result = this.db.prepare('UPDATE studio_jobs SET lease_until=? WHERE id=? AND lease_until>?')
      .run(until, String(id), at);
    return {ok: result.changes === 1, until};
  }


  step(jobId, name, {state = 'running', inputHash = '', output = null} = {}) {
    this.ensure();
    const at = this.now();
    const existing = this.db.prepare('SELECT * FROM studio_steps WHERE job_id=? AND name=?')
      .get(String(jobId), String(name));
    if (!existing) {
      const seq = (this.db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM studio_steps WHERE job_id=?')
        .get(String(jobId))?.n || 0) + 1;
      this.db.prepare(`INSERT INTO studio_steps(id,job_id,seq,name,state,input_hash,output_json,attempts,started_at,ended_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), String(jobId), seq, String(name), state,
        String(inputHash), output === null ? '' : json(output), 1, at, state === 'ok' ? at : 0);
      return {ok: true, cached: false, step: this.stepGet(jobId, name)};
    }
    if (existing.state === 'ok' && String(existing.input_hash) === String(inputHash) && inputHash) {
      return {ok: true, cached: true, step: this.stepGet(jobId, name)};
    }
    this.db.prepare(`UPDATE studio_steps SET state=?, input_hash=?, output_json=?, attempts=attempts+1,
      started_at=?, ended_at=? WHERE id=?`).run(state, String(inputHash),
      output === null ? existing.output_json : json(output), at, state === 'ok' ? at : 0, existing.id);
    return {ok: true, cached: false, step: this.stepGet(jobId, name)};
  }

  stepGet(jobId, name) {
    this.ensure();
    const row = this.db.prepare('SELECT * FROM studio_steps WHERE job_id=? AND name=?')
      .get(String(jobId), String(name));
    if (!row) return null;
    return {id: row.id, jobId: row.job_id, seq: row.seq, name: row.name, state: row.state,
      inputHash: row.input_hash, output: parse(row.output_json, null), attempts: row.attempts,
      startedAt: row.started_at, endedAt: row.ended_at};
  }

  steps(jobId) {
    this.ensure();
    return this.db.prepare('SELECT name,state FROM studio_steps WHERE job_id=? ORDER BY seq').all(String(jobId))
      .map(r => ({name: r.name, state: r.state}));
  }

  addAsset(jobId, asset = {}) {
    this.ensure();
    const source = String(asset.source || '');
    if (!ASSET_SOURCES.includes(source)) return {ok: false, code: 'STUDIO_ASSET_SOURCE_INVALID', source};
    if (!asset.path) return {ok: false, code: 'STUDIO_ASSET_NO_PATH'};


    const basis = String(asset.basis || 'unknown');
    if (!ASSET_BASIS.includes(basis)) return {ok: false, code: 'STUDIO_ASSET_BASIS_INVALID', basis};
    const id = randomUUID();

    const publishable = asset.publishable === undefined
      ? (DEFAULT_PUBLISHABLE[source] ?? 1) : (asset.publishable ? 1 : 0);
    this.db.prepare(`INSERT INTO studio_assets(id,job_id,role,kind,path,bytes,source,origin_url,bvid,at_s,license,publishable,degraded_from,created_at,
        basis,usable,usable_note,consent_ref,approved_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, String(jobId), String(asset.role || 'misc'),
      String(asset.kind || 'file'), String(asset.path), Number(asset.bytes) || 0, source,
      String(asset.originUrl || ''), String(asset.bvid || ''), Number(asset.atS) || 0,
      String(asset.license || ''), publishable, String(asset.degradedFrom || ''), this.now(),
      basis, asset.usable === undefined ? 1 : (asset.usable ? 1 : 0), String(asset.usableNote || ''),
      String(asset.consentRef || ''), Number(asset.approvedAt) || 0);
    return {ok: true, id};
  }

  assets(jobId, role = null) {
    this.ensure();
    const rows = role
      ? this.db.prepare('SELECT * FROM studio_assets WHERE job_id=? AND role=? ORDER BY created_at').all(String(jobId), String(role))
      : this.db.prepare('SELECT * FROM studio_assets WHERE job_id=? ORDER BY created_at').all(String(jobId));
    return rows.map(r => ({id: r.id, role: r.role, kind: r.kind, path: r.path, bytes: r.bytes,
      source: r.source, originUrl: r.origin_url, bvid: r.bvid, atS: r.at_s, license: r.license,
      publishable: !!r.publishable, degradedFrom: r.degraded_from,
      basis: r.basis, usable: !!r.usable, usableNote: r.usable_note,
      consentRef: r.consent_ref, approvedAt: r.approved_at,

      publishOk: !!r.publishable && !!r.usable && PUBLISH_OK_BASIS.has(String(r.basis))}));
  }


  blockersForPublish(jobId) {
    return this.assets(jobId).filter(a => !a.publishOk)
      .map(a => ({assetId: a.id, role: a.role, source: a.source, basis: a.basis,
        publishable: a.publishable, usable: a.usable,
        why: !a.usable ? 'not-usable' : (!a.publishable ? 'marked-unpublishable' : 'basis-not-publish-ok')}));
  }


  startRun(jobId, {kind = 'render', step = '', model = '', provider = '', inputChars = 0, data = {}} = {}) {
    this.ensure();
    if (!RUN_KINDS.includes(kind)) return {ok: false, code: 'STUDIO_RUN_KIND_INVALID', kind};
    const id = randomUUID();
    const at = this.now();
    this.db.prepare(`INSERT INTO studio_runs(id,job_id,kind,step,model,provider,state,input_chars,started_at,data_json)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, String(jobId), kind, String(step), String(model), String(provider),
      'running', Number(inputChars) || 0, at, json(data));
    return {ok: true, id, startedAt: at};
  }

  finishRun(runId, {state = 'ok', usage = null, cost = null, errorCode = '', errorText = '', data = null} = {}) {
    this.ensure();
    const row = this.db.prepare('SELECT * FROM studio_runs WHERE id=?').get(String(runId));
    if (!row) return {ok: false, code: 'STUDIO_RUN_NOT_FOUND'};
    const at = this.now();
    const usageKnown = !!(usage && Number.isFinite(usage.input_tokens) && Number.isFinite(usage.output_tokens));
    const costKnown = Number.isFinite(cost);
    const merged = data ? {...parse(row.data_json, {}), ...data} : parse(row.data_json, {});
    this.db.prepare(`UPDATE studio_runs SET state=?,error_code=?,error_text=?,input_tokens=?,output_tokens=?,
        usage_known=?,cost=?,cost_known=?,ended_at=?,elapsed_ms=?,data_json=? WHERE id=?`).run(
      String(state), String(errorCode), String(errorText).slice(0, 400),
      usageKnown ? Math.max(0, Math.round(usage.input_tokens)) : 0,
      usageKnown ? Math.max(0, Math.round(usage.output_tokens)) : 0,
      usageKnown ? 1 : 0,
      costKnown ? Number(cost) : 0, costKnown ? 1 : 0,
      at, Math.max(0, at - Number(row.started_at) || 0), json(merged), String(runId));
    return {ok: true, usageKnown, costKnown};
  }

  runs(jobId, limit = 100) {
    this.ensure();
    return this.db.prepare('SELECT * FROM studio_runs WHERE job_id=? ORDER BY started_at').all(String(jobId))
      .slice(0, Math.max(1, Math.min(500, Number(limit) || 100)))
      .map(r => ({id: r.id, kind: r.kind, step: r.step, model: r.model, provider: r.provider,
        state: r.state, errorCode: r.error_code, errorText: r.error_text,
        inputChars: r.input_chars, inputTokens: r.input_tokens, outputTokens: r.output_tokens,
        usageKnown: !!r.usage_known, cost: r.cost, costKnown: !!r.cost_known,
        startedAt: r.started_at, endedAt: r.ended_at, elapsedMs: r.elapsed_ms, data: parse(r.data_json, {})}));
  }


  costOf(jobId) {
    const runs = this.runs(jobId, 500);
    const known = runs.filter(r => r.usageKnown);
    const costKnown = runs.filter(r => r.costKnown);
    return {
      runs: runs.length,
      inputTokens: known.reduce((n, r) => n + r.inputTokens, 0),
      outputTokens: known.reduce((n, r) => n + r.outputTokens, 0),
      cost: costKnown.reduce((n, r) => n + Number(r.cost || 0), 0),
      usageKnownRuns: known.length, usageUnknownRuns: runs.length - known.length,
      costKnownRuns: costKnown.length, costUnknownRuns: runs.length - costKnown.length,
      elapsedMs: runs.reduce((n, r) => n + Number(r.elapsed_ms || 0), 0)
    };
  }


  pause(jobId, {by = '', reason = ''} = {}) {
    this.ensure();
    const job = this.get(jobId);
    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND'};
    if (TERMINAL.has(job.state)) return {ok: false, code: 'STUDIO_JOB_TERMINAL', state: job.state};
    const at = this.now();
    this.db.prepare(`INSERT INTO studio_controls(job_id,paused,paused_at,paused_by,reason,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET paused=1,paused_at=excluded.paused_at,
      paused_by=excluded.paused_by,reason=excluded.reason,updated_at=excluded.updated_at`)
      .run(String(jobId), 1, at, String(by), String(reason), at);
    this.db.prepare('UPDATE studio_jobs SET paused=1,paused_at=?,lease_until=0,updated_at=? WHERE id=?')
      .run(at, at, String(jobId));
    this.event(jobId, 'paused', {by, reason});
    return {ok: true, job: this.get(jobId)};
  }


  resume(jobId, {by = ''} = {}) {
    this.ensure();
    const job = this.get(jobId);
    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND'};
    if (TERMINAL.has(job.state)) return {ok: false, code: 'STUDIO_JOB_TERMINAL', state: job.state};
    const at = this.now();
    this.db.prepare(`INSERT INTO studio_controls(job_id,paused,paused_at,paused_by,reason,updated_at)
      VALUES(?,0,0,?,?,?) ON CONFLICT(job_id) DO UPDATE SET paused=0,paused_at=0,paused_by=excluded.paused_by,
      reason='',updated_at=excluded.updated_at`).run(String(jobId), String(by), '', at);
    this.db.prepare('UPDATE studio_jobs SET paused=0,paused_at=0,updated_at=? WHERE id=?').run(at, String(jobId));
    this.event(jobId, 'resumed', {by});
    return {ok: true, job: this.get(jobId)};
  }


  cancel(jobId, {by = '', reason = ''} = {}) {
    this.ensure();
    const job = this.get(jobId);
    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND'};
    if (TERMINAL.has(job.state)) return {ok: false, code: 'STUDIO_JOB_TERMINAL', state: job.state};


    if (job.state === 'uploading') return {ok: false, code: 'STUDIO_UPLOAD_IN_FLIGHT'};
    const done = this.transition(jobId, job.state, 'cancelled', {errorCode: 'CANCELLED', errorText: String(reason || by)});
    if (!done.ok) return done;
    this.db.prepare('UPDATE studio_controls SET paused=0,updated_at=? WHERE job_id=?').run(this.now(), String(jobId));
    return done;
  }


  reopen(jobId, {by = '', reason = '', rounds = 0} = {}) {
    this.ensure();
    const job = this.get(jobId);
    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND'};
    if (!AWAITING_DECISION.has(job.state)) {
      return {ok: false, code: 'STUDIO_NOT_REOPENABLE', state: job.state};
    }
    const at = this.now();


    const reset = this.#writeFields(jobId, job.state, {reviewRounds: 0, errorCode: '', errorText: ''});
    if (!reset.ok) return {ok: false, code: reset.code};
    const moved = this.transition(jobId, job.state, 'reviewing', {});
    if (!moved.ok) return moved;
    this.db.prepare('UPDATE studio_controls SET paused=0,updated_at=? WHERE job_id=?').run(at, String(jobId));


    const count = Number(job.meta?.reopenCount || 0) + 1;
    this.patch(jobId, {meta: {...(job.meta || {}), reopenCount: count,
      lastReopenBy: String(by), lastReopenAt: at}});
    this.event(jobId, 'reopened', {by: String(by), reason: String(reason).slice(0, 200),
      count, roundsClearedFrom: Number(job.reviewRounds) || 0, forRounds: Number(rounds) || 0});
    return {ok: true, job: this.get(jobId), count};
  }

  control(jobId) {
    this.ensure();
    const row = this.db.prepare('SELECT * FROM studio_controls WHERE job_id=?').get(String(jobId));
    return row ? {paused: !!row.paused, pausedAt: row.paused_at, pausedBy: row.paused_by, reason: row.reason} : null;
  }


  static WAITING_FOR_HUMAN = ['proposed', 'uploading', 'submitted', 'upload_uncertain', 'interrupted'];


  runnable(now = this.now()) {
    this.ensure();
    const marks = WORK_STATES.filter(s => !StudioStore.WAITING_FOR_HUMAN.includes(s));
    if (!marks.length) return [];
    const holes = marks.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM studio_jobs
      WHERE state IN (${holes}) AND paused=0 AND lease_until<? ORDER BY updated_at ASC LIMIT 5`)
      .all(...marks, Number(now)).map(r => this.#row(r));
  }

  event(jobId, kind, data = {}) {
    this.ensure();
    this.db.prepare('INSERT INTO studio_events(id,job_id,at,kind,data_json) VALUES(?,?,?,?,?)')
      .run(randomUUID(), String(jobId), this.now(), String(kind), json(data));
  }

  events(jobId, limit = 50) {
    this.ensure();
    return this.db.prepare('SELECT * FROM studio_events WHERE job_id=? ORDER BY at DESC LIMIT ?')
      .all(String(jobId), Math.max(1, Math.min(500, Number(limit) || 50)))
      .map(r => ({at: r.at, kind: r.kind, data: parse(r.data_json, {})}));
  }


  dueForWork(now = this.now()) {
    this.ensure();
    const marks = WORK_STATES.filter(s => s !== 'interrupted');
    const holes = marks.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM studio_jobs
      WHERE state IN (${holes}) AND lease_until<? ORDER BY updated_at ASC LIMIT 5`)
      .all(...marks, Number(now)).map(r => this.#row(r));
  }


  recover(now = this.now()) {
    this.ensure();
    const rows = this.db.prepare(`SELECT * FROM studio_jobs
      WHERE lease_until>0 AND lease_until<? AND state NOT IN ('published','rejected','review_rejected','cancelled','expired','failed')`)
      .all(Number(now));
    let interrupted = 0;
    let uncertain = 0;
    for (const row of rows) {
      if (row.state === 'uploading') {
        const upload = this.db.prepare('SELECT submit_clicked FROM studio_uploads WHERE job_id=? ORDER BY created_at DESC LIMIT 1')
          .get(row.id);
        if (upload?.submit_clicked) {
          this.db.prepare("UPDATE studio_jobs SET state='upload_uncertain',lease_until=0,updated_at=?,error_code='SUBMIT_RESULT_UNKNOWN' WHERE id=?")
            .run(Number(now), row.id);
          this.event(row.id, 'recover', {from: 'uploading', to: 'upload_uncertain', why: 'submit 已点过，不能重投'});
          uncertain++;
          continue;
        }
      }
      const done = this.transition(row.id, row.state, 'interrupted', {
        errorCode: 'SERVICE_RESTART', errorText: '进程重启时这一步还没结束'
      });
      if (done.ok) {


        const meta = this.get(row.id)?.meta || {};
        this.patch(row.id, {meta: {...meta, interruptedFrom: row.state}});
        this.event(row.id, 'recover', {from: row.state, to: 'interrupted', why: '进程重启时这一步还没结束'});
        interrupted++;
      }
    }
    const runsClosed = this.#closeDeadRuns(Number(now));
    return {interrupted, uncertain, runsClosed};
  }


  closeDeadRuns(now = this.now()) {
    return this.#closeDeadRuns(Number(now));
  }


  #closeDeadRuns(now) {


    const open = this.db.prepare(`SELECT r.id, r.job_id, r.started_at, j.lease_until, j.state AS job_state
      FROM studio_runs r JOIN studio_jobs j ON j.id=r.job_id
      WHERE r.state='running' AND r.ended_at=0 ORDER BY r.started_at DESC, r.rowid DESC`).all();
    if (!open.length) return 0;
    const newest = new Map();
    for (const run of open) if (!newest.has(run.job_id)) newest.set(run.job_id, run.id);
    let closed = 0;
    for (const run of open) {
      const dead = Number(run.lease_until) <= Number(now)
        || run.job_state === 'interrupted'
        || newest.get(run.job_id) !== run.id;
      if (!dead) continue;
      const done = this.db.prepare(`UPDATE studio_runs SET state='failed', error_code='SERVICE_RESTART',
          error_text=?, ended_at=?, elapsed_ms=? WHERE id=? AND state='running' AND ended_at=0`)
        .run('进程重启时这趟没结束，没人再写它的结果', now, Math.max(0, now - Number(run.started_at || now)), run.id);
      if (Number(done.changes) > 0) closed++;
    }
    return closed;
  }


  claimUpload(jobId, renderHash) {
    this.ensure();
    if (!renderHash) return {ok: false, code: 'STUDIO_RENDER_HASH_MISSING'};
    const at = this.now();
    try {
      this.db.prepare(`INSERT INTO studio_uploads(id,job_id,render_hash,state,created_at,updated_at)
        VALUES(?,?,?,?,?,?)`).run(randomUUID(), String(jobId), String(renderHash), 'claimed', at, at);
      return {ok: true};
    } catch (error) {
      if (/UNIQUE/i.test(String(error?.message || ''))) {
        const row = this.db.prepare('SELECT job_id,bv FROM studio_uploads WHERE render_hash=?').get(String(renderHash));
        return {ok: false, code: 'UPLOAD_DUPLICATE_RENDER', jobId: row?.job_id || '', bv: row?.bv || ''};
      }
      throw error;
    }
  }

  markSubmitClicked(jobId, renderHash) {
    this.ensure();
    this.db.prepare('UPDATE studio_uploads SET submit_clicked=1,state=?,updated_at=? WHERE render_hash=?')
      .run('submitting', this.now(), String(renderHash));
  }

  finishUpload(jobId, renderHash, state, bv = '') {
    this.ensure();
    this.db.prepare('UPDATE studio_uploads SET state=?,bv=?,updated_at=? WHERE render_hash=?')
      .run(String(state), String(bv), this.now(), String(renderHash));
  }


  releaseUpload(jobId, renderHash) {
    this.ensure();
    const row = this.db.prepare('SELECT submit_clicked,state FROM studio_uploads WHERE render_hash=?')
      .get(String(renderHash));
    if (!row) return {ok: true, released: false, why: 'not-claimed'};
    if (row.submit_clicked) return {ok: false, code: 'UPLOAD_ALREADY_CLICKED', released: false};
    this.db.prepare('DELETE FROM studio_uploads WHERE render_hash=? AND submit_clicked=0')
      .run(String(renderHash));
    return {ok: true, released: true};
  }

  uploadByRenderHash(renderHash) {
    this.ensure();
    const row = this.db.prepare('SELECT * FROM studio_uploads WHERE render_hash=?').get(String(renderHash));
    return row ? {jobId: row.job_id, state: row.state, bv: row.bv, submitClicked: !!row.submit_clicked} : null;
  }
}
