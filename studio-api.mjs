


import {ideaHash} from './studio-store.mjs';


const ASSET_MATERIALS = new Set(['vibe', 'sing', 'gallery', 'draw', 'frame']);


function view(job, store) {
  if (!job) return null;
  return {
    id: job.id, state: job.state, idea: job.idea, title: job.title, desc: job.desc, tags: job.tags,
    brief: job.brief ? String(job.brief).slice(0, 400) : '',
    paused: job.paused, pausedAt: job.pausedAt || 0,
    reviewRounds: job.reviewRounds, titleOptions: job.titleOptions, reviewNotes: job.reviewNotes,
    videoPath: job.videoPath, videoBytes: job.videoBytes, durationS: job.durationS,
    coverPath: job.coverPath, renderHash: job.renderHash,
    bv: job.bv, createdAt: job.createdAt, updatedAt: job.updatedAt,
    errorCode: job.errorCode, errorText: job.errorText,

    meta: job.meta || {}, autonomyTaskId: job.autonomyTaskId || '',
    approvedBy: job.approvedBy || '', approvedAt: job.approvedAt || 0,
    cost: store.costOf(job.id),
    steps: store.steps(job.id).map(s => s.name),

    publishBlockers: store.blockersForPublish(job.id),
    approvalId: job.approvalId || '', publishTicket: job.publishTicket || ''
  };
}


export class StudioApi {
  constructor({store, propose = null, sink = null, mint = null, spawnWorker = null, now = () => Date.now()}) {
    if (!store) throw Error('STUDIO_API_NO_STORE');
    this.store = store;
    this.propose = propose;
    this.sink = sink || {};


    this.mint = mint;


    this.spawnWorker = spawnWorker;
    this.now = now;
  }


  list({state = null, limit = 20, active = false} = {}) {
    const jobs = active ? this.store.active()
      : this.store.list({state, limit});
    return jobs.map(j => view(j, this.store));
  }

  get(id) {
    return view(this.store.get(id), this.store);
  }


  overview({limit = 10} = {}) {
    const jobs = this.list({limit});
    return {
      jobs,
      counts: jobs.reduce((acc, j) => {
        acc[j.state] = (acc[j.state] || 0) + 1;
        return acc;
      }, {}),


      note: 'token 只统计模型报了用量的那些 run；usageUnknownRuns 是未报条数。网关没有余额接口，这里不显示"剩余额度"。'
    };
  }


  detail(id) {
    const job = this.store.get(id);
    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND'};
    return {ok: true, job: view(job, this.store),
      assets: this.store.assets(id),
      runs: this.store.runs(id),
      events: this.store.events(id, 100)};
  }


  craftTrace(jobId, {limit = 200} = {}) {
    const all = this.store.events(jobId, Math.max(1, Math.min(500, Number(limit) || 200)));
    return all
      .filter(e => /^craft/.test(String(e.kind || '')))
      .map(e => {


        const inner = String(e.data?.type || '').trim();
        return {at: Number(e.at) || 0, kind: inner || e.kind, data: e.data || {}};
      })
      .sort((a, b) => a.at - b.at);
  }


  create({idea = '', ownerChat = '', meta = {}, deadlineAt = 0} = {}) {
    const text = String(idea || '').trim();
    if (!text) return {ok: false, code: 'STUDIO_IDEA_EMPTY'};
    const job = this.store.create({idea: text, ownerChat, meta, deadlineAt});
    return {ok: true, job: view(job, this.store)};
  }

  pause(id, {by = 'panel', reason = ''} = {}) {
    const r = this.store.pause(id, {by, reason});
    if (r.ok) this.sink.notify?.(`已经把《${r.job.title || r.job.idea.slice(0, 20)}》暂停了。`);
    return r.ok ? {ok: true, job: view(r.job, this.store)} : r;
  }


  approve(id, {by = '', spec = null, minutes = 0, mint = null} = {}) {
    const job = this.store.get(id);
    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND'};

    if (!['idea', 'proposed'].includes(job.state)) {
      return {ok: false, code: 'STUDIO_NOT_APPROVABLE', state: job.state};
    }


    if (by === null || by === undefined) return {ok: false, code: 'STUDIO_APPROVER_REQUIRED'};
    const approver = String(by).trim();
    if (!approver || approver === 'null' || approver === 'undefined') {
      return {ok: false, code: 'STUDIO_APPROVER_REQUIRED'};
    }

    const meta = job.meta || {};
    const materials = Array.isArray(meta.materials) ? meta.materials.filter(Boolean) : [];


    const caps = ['video.produce', 'video.publish', 'video.read', 'video.note', 'image.generate'];
    const makeTask = mint || this.mint;
    let task = null;
    if (typeof makeTask === 'function') {
      task = makeTask({
        purpose: `主人批准了《${job.title || job.idea.slice(0, 24)}》，开始制作`,
        capabilities: caps,
        minutes: Math.max(5, Math.min(720, Number(minutes) || 0)) || 120,
        delegator: approver,
        sessionId: `studio:${job.id}`
      });
      if (!task?.id) return {ok: false, code: 'STUDIO_AUTONOMY_MINT_FAILED'};
    } else {


      return {ok: false, code: 'STUDIO_AUTONOMY_MINT_MISSING'};
    }


    const ownerSpec = spec === null || spec === undefined ? '' : String(spec).trim().slice(0, 600);
    let moved = job.state === 'idea'
      ? this.store.transition(id, 'idea', 'proposed', {})
      : {ok: true};
    if (!moved.ok) return moved;
    moved = this.store.transition(id, 'proposed', 'approved', {
      autonomyTaskId: task.id, approvedBy: approver, approvedAt: this.now(),
      ...(ownerSpec ? {meta: {...meta, ownerSpec}} : {})
    });
    if (!moved.ok) return moved;

    this.store.event(id, 'approved', {
      by: approver, autonomyTaskId: task.id, capabilities: caps,
      materials, durationSec: Number(meta.durationSec) || 0,
      spec: spec ? String(spec).slice(0, 400) : ''
    });


    let started = null;
    if (typeof this.spawnWorker === 'function') {
      try { started = this.spawnWorker(id); }
      catch (error) { started = {ok: false, code: 'STUDIO_SPAWN_FAILED',
        error: String(error?.message || error).slice(0, 160)}; }
    }
    return {ok: true, job: view(moved.job, this.store),
      autonomy: {id: task.id, capabilities: caps, expiresAt: task.expiresAt},
      worker: started};
  }


  approvalBrief(id) {
    const job = this.store.get(id);
    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND'};
    const meta = job.meta || {};
    const materials = Array.isArray(meta.materials) ? meta.materials.filter(Boolean) : [];
    const LABEL = {vibe: '自己写的动画', sing: '翻唱配乐', gallery: '自己的图库',
      draw: '现画新图', frame: '别人视频的抽帧'};
    const lines = [
      `片名：${job.title || '(她还没定暂定名)'}`,
      `立意：${job.idea}`,
      `打算用的素材：${materials.length ? materials.map(m => LABEL[m] || m).join('、') : '(她没说，开工时再定)'}`,
      `计划时长：${Number(meta.durationSec) ? Number(meta.durationSec) + ' 秒' : '(没说)'}`
    ];
    const risks = [];
    if (materials.includes('frame')) {

      risks.push('用到别人的视频抽帧：这类素材默认不进公开成片，要说得清来源');
    }
    if (!materials.length) risks.push('素材没定：开工后可能还要再问你一次');
    const cost = this.store.costOf(id);
    return {ok: true, job: view(job, this.store), materials, lines,
      risks,
      includesPublish: true,
      cost: {tokens: cost, note: '这是已花费的量；开工前为 0。网关没有余额接口，不显示剩余额度。'},
      text: '她提了一条视频提案，请你看看：\n' + lines.join('\n') +
        (risks.length ? '\n\n需要注意：\n- ' + risks.join('\n- ') : '') +


        '\n\n同意就批准：她会自己做完，**做完直接发到 B 站**（你批准的就是整条链路）。' +
        '\n发布前仍会自动核对：登录的必须是她自己的号、素材依据够不够、同一条不重复投；任何一项不过就停在原地等你。' +
        '\n不同意的直接放弃，不用给她理由。'
    };
  }

  resume(id, {by = 'panel'} = {}) {
    const r = this.store.resume(id, {by});
    return r.ok ? {ok: true, job: view(r.job, this.store)} : r;
  }


  reopen(id, {by = 'panel', reason = ''} = {}) {
    const r = this.store.reopen(id, {by, reason});
    if (!r.ok) return r;


    try { this.spawnWorker?.(String(id)); } catch {                     }
    return {ok: true, job: r.job, count: r.count};
  }

  cancel(id, {by = 'panel', reason = ''} = {}) {
    const r = this.store.cancel(id, {by, reason});
    return r.ok ? {ok: true, job: view(r.job, this.store)} : r;
  }


  settleUpload(id, {decision = '', bv = '', by = 'panel', evidence = ''} = {}) {
    const job = this.store.get(id);
    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND'};
    if (job.state !== 'upload_uncertain') {
      return {ok: false, code: 'STUDIO_NOT_UNCERTAIN', state: job.state};
    }
    if (!['submitted', 'published', 'rejected'].includes(decision)) {
      return {ok: false, code: 'STUDIO_DECISION_INVALID', decision};
    }
    if (!String(by).trim()) return {ok: false, code: 'STUDIO_DECIDER_REQUIRED'};
    const r = this.store.transition(id, 'upload_uncertain', decision, {bv});
    if (!r.ok) return r;
    this.store.event(id, 'upload_settled', {decision, bv, by, evidence: String(evidence).slice(0, 200)});
    return {ok: true, job: view(r.job, this.store)};
  }


  startRun(id, {kind = 'render', step = '', model = '', provider = '', inputChars = 0, data = {}} = {}) {
    return this.store.startRun(id, {kind, step, model, provider, inputChars, data});
  }

  finishRun(runId, patch = {}) {
    return this.store.finishRun(runId, patch);
  }


  async withRun(id, {kind = 'render', step = '', model = '', provider = '', inputChars = 0, data = {}}, fn) {
    const started = this.startRun(id, {kind, step, model, provider, inputChars, data});
    if (!started.ok) return {ok: false, code: started.code};
    try {
      const result = await fn();
      const usage = result?.usage || result?.raw?.usage || null;
      this.finishRun(started.id, {state: 'ok', usage, cost: result?.cost ?? null,
        data: {reportedModel: result?.model || null}});
      return result;
    } catch (error) {
      this.finishRun(started.id, {state: 'failed', errorCode: error?.code || 'RUN_FAILED',
        errorText: String(error?.message || error), usage: error?.usage || null});
      throw error;
    }
  }


  runnable({limit = 3} = {}) {
    return this.store.runnable().slice(0, Math.max(1, Math.min(20, Number(limit) || 3)))
      .map(j => view(j, this.store));
  }


  recover() {
    return this.store.recover();
  }


  async proposeIdea({context = '', max = 3} = {}) {
    if (typeof this.propose !== 'function') return {ok: false, code: 'STUDIO_PROPOSE_UNAVAILABLE'};
    const produced = await this.propose({context, max});
    const ideas = Array.isArray(produced) ? produced : (produced?.ideas || []);
    const created = [];
    for (const idea of ideas.slice(0, Math.max(1, Math.min(5, Number(max) || 3)))) {
      const raw = typeof idea === 'string' ? {idea} : (idea || {});
      const text = String(raw.idea || '').trim();
      if (!text) continue;

      const dup = this.store.byIdeaHash(ideaHash(text), this.now() - 86400000);
      if (dup) continue;
      const materials = Array.isArray(raw.materials) ? raw.materials.filter(m => ASSET_MATERIALS.has(m)) : [];
      const proposedTitle = String(raw.title || '').trim().slice(0, 80);
      const job = this.store.create({
        idea: text,
        meta: {
          proposed: true,
          proposedBy: 'self',
          ...(proposedTitle ? {proposedTitle} : {}),
          ...(materials.length ? {materials} : {}),
          ...(Number(raw.durationSec) > 0 ? {durationSec: Math.round(Number(raw.durationSec))} : {})
        }
      });


      const moved = this.store.transition(job.id, 'idea', 'proposed',


        proposedTitle ? {title: proposedTitle} : {});
      if (!moved.ok) {
        return {ok: false, code: moved.code || 'STUDIO_PROPOSE_STATE_FAILED', job: view(job, this.store)};
      }

      this.sink.notify?.(this.approvalBrief(job.id)?.text || `她提了一条新提案：${text.slice(0, 60)}`);
      created.push(view(this.store.get(job.id), this.store));
    }
    return {ok: true, created};
  }
}
