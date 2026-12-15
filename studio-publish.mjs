


import fs from 'node:fs';
import path from 'node:path';
import {randomUUID, randomBytes} from 'node:crypto';


export const PREFLIGHT_CHECKS = [
  'render-exists', 'render-playable', 'assets-basis-ok',
  'account-is-self', 'title-present', 'submission-fields-ok',
  'not-already-submitted', 'no-in-flight-upload'
];


export function checkAccount({session = null, expectedMid = '', ownerAccount = null} = {}) {
  const mid = String(session?.mid || '');
  const want = String(expectedMid || '');
  if (!mid) return {ok: false, code: 'BILI_NOT_LOGGED_IN', detail: '没有可用的登录会话'};
  if (!want) return {ok: false, code: 'BILI_EXPECTED_MID_UNKNOWN',
    detail: '本地没有她自己的账号记录，无法确认这次登录的是谁'};
  if (mid !== want) {

    return {ok: false, code: 'BILI_WRONG_ACCOUNT', detail: `当前登录 mid 与预期的${want.slice(0, 4)}**** 不一致`};
  }
  const ownerMid = String(ownerAccount?.mid || '');
  if (ownerMid && mid === ownerMid) {

    return {ok: false, code: 'BILI_OWNER_ACCOUNT', detail: '当前登录的是主人的账号，不能用它投稿'};
  }
  return {ok: true, mid, uname: String(session?.uname || '')};
}


export function selfMidFrom(root) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(String(root || '.'), 'data', 'bili-session.json'), 'utf8'));
    return String(raw.mid || '');
  } catch { return ''; }
}


export class PublishGate {


  constructor({store, root, session = null, submit = null, transfer = null, probe = null,
    tid = 0, now = () => Date.now()}) {
    if (!store) throw Error('PUBLISH_GATE_NO_STORE');
    this.store = store;
    this.root = root;
    this.sessionOf = session;
    this.submit = submit;


    this.tid = Number(tid) || 0;


    this.transfer = transfer;

    this.probe = probe;
    this.now = now;

    this.pending = new Map();
  }


  async preflight(jobId, {session = null, expectedMid = null} = {}) {
    const job = this.store.get(jobId);
    const checks = [];
    const add = (check, ok, detail = '') => checks.push({check, ok: !!ok, detail: String(detail).slice(0, 200)});

    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND', checks: []};

    add('render-exists', !!job.videoPath && fs.existsSync(job.videoPath),
      job.videoPath ? '路径已记录但文件不在' : '还没有成片');

    let info = null;
    if (job.videoPath && fs.existsSync(job.videoPath)) {
      const probe = this.probe || (await import('./studio-steps.mjs')).probe;
      info = await probe(job.videoPath, {});
      add('render-playable', info.ok && info.hasVideo && info.bytes > 0,
        info.ok ? `video=${info.hasVideo} bytes=${info.bytes} dur=${info.durationS}` : info.error);
    } else {
      add('render-playable', false, '没有可解析的成片');
    }

    const blockers = this.store.blockersForPublish(jobId);
    add('assets-basis-ok', blockers.length === 0,
      blockers.length ? `${blockers.length} 段素材依据不足：${blockers.map(b => b.why).join(',')}` : '');


    const live = session || (this.sessionOf ? await this.sessionOf().catch(error => ({error: String(error?.message || error)})) : null);
    const expect = expectedMid === null ? selfMidFrom(this.root) : String(expectedMid || '');
    const {loadOwnerAccount} = await import('./bili-owner.mjs');
    const account = checkAccount({session: live, expectedMid: expect, ownerAccount: loadOwnerAccount(this.root)});
    add('account-is-self', account.ok, account.ok ? `mid=${String(account.mid).slice(0, 4)}****` : `${account.code}: ${account.detail}`);

    add('title-present', !!String(job.title || '').trim(), job.title ? '' : '还没有标题');


    const tid = Number(this.tid || 0) || Number(job.meta?.tid || 0);
    const tags = Array.isArray(job.tags) ? job.tags.filter(t => String(t || '').trim()) : [];
    const lacks = [];
    if (!tags.length) lacks.push('标签');
    if (!(tid > 0)) lacks.push('分区');
    add('submission-fields-ok', lacks.length === 0,
      lacks.length ? `还缺${lacks.join('、')}` : `tags=${tags.length} tid=${tid}`);


    const upload = job.renderHash ? this.store.uploadByRenderHash(job.renderHash) : null;
    add('not-already-submitted', !(upload?.submitClicked), upload?.submitClicked ? `已提交过，状态 ${upload.state}` : '');
    add('no-in-flight-upload', job.state !== 'uploading' || !upload?.submitClicked,
      job.state === 'uploading' && upload?.submitClicked ? '正在投稿中' : '');

    const failed = checks.filter(c => !c.ok);
    return {
      ok: failed.length === 0, job: {id: job.id, state: job.state, title: job.title,
        videoPath: job.videoPath, renderHash: job.renderHash, durationS: job.durationS},
      checks, failed: failed.map(c => c.check),
      info,
      note: failed.length ? '有项目没过，不投。' : '检查全过；仍需要一个明确批准才会真的投出去。'
    };
  }


  async prepare(jobId, {by = '', session = null, expectedMid = null, ttlMs = 30 * 60 * 1000} = {}) {
    const gate = await this.preflight(jobId, {session, expectedMid});
    if (!gate.ok) return {ok: false, code: 'PUBLISH_PREFLIGHT_FAILED', ...gate};
    const nonce = randomBytes(12).toString('hex');
    const at = this.now();
    this.pending.set(nonce, {jobId, renderHash: gate.job.renderHash, at, expiresAt: at + ttlMs, by});
    this.store.event(jobId, 'publish_prepared', {by, nonce: nonce.slice(0, 8), checks: gate.checks.length});
    return {ok: true, nonce, expiresAt: at + ttlMs, job: gate.job, checks: gate.checks,
      note: '等待明确批准；批准后才会真的提交。'};
  }

  isPrepared(jobId, renderHash) {
    for (const [, v] of this.pending) {
      if (v.jobId === jobId && (!renderHash || v.renderHash === renderHash)) return true;
    }
    return false;
  }


  async commit(jobId, {nonce = '', approved = false, by = '', dryRun = false, session = null, expectedMid = null} = {}) {
    const record = this.pending.get(String(nonce));
    if (!record) return {ok: false, code: 'PUBLISH_NOT_PREPARED', detail: '没有对应的准备记录，或已经用过了'};
    if (record.jobId !== jobId) return {ok: false, code: 'PUBLISH_NONCE_MISMATCH'};
    if (this.now() > record.expiresAt) {
      this.pending.delete(String(nonce));
      return {ok: false, code: 'PUBLISH_APPROVAL_EXPIRED'};
    }


    if (approved !== true) {
      return {ok: false, code: 'PUBLISH_APPROVAL_REQUIRED', detail: '没有收到明确批准'};
    }

    this.pending.delete(String(nonce));


    const gate = await this.preflight(jobId, {session, expectedMid});
    if (!gate.ok) return {ok: false, code: 'PUBLISH_PREFLIGHT_FAILED', ...gate};

    const job = this.store.get(jobId);

    if (dryRun) {


      this.store.event(jobId, 'publish_dry_run', {by, title: job.title, renderHash: job.renderHash});
      return {ok: true, dryRun: true, wouldSubmit: {
        jobId, title: job.title, desc: job.desc, tags: job.tags,
        video: job.videoPath, cover: job.coverPath, renderHash: job.renderHash,
        account: gate.checks.find(c => c.check === 'account-is-self')?.detail || ''
      }, note: '这是 dry-run：到"即将点击"为止，没有提交任何内容，也没占用投稿名额。'};
    }


    if (typeof this.submit !== 'function') {
      this.store.event(jobId, 'publish_not_configured', {by, reason: 'SUBMIT_IMPL_MISSING'});
      return {ok: false, code: 'SUBMIT_IMPL_MISSING',
        detail: '还没有接上真实提交器，本次**没有**点击提交、也没有占用投稿记录；配好后可以重来。',
        state: job.state};
    }

    const claimed = this.store.claimUpload(jobId, job.renderHash);
    if (!claimed.ok) return {ok: false, code: claimed.code};


    let uploaded = null;
    if (typeof this.transfer === 'function') {
      let out;
      try {
        out = await this.transfer({job, by});
      } catch (error) {
        out = {ok: false, code: 'UPLOAD_FAILED', stage: 'transfer',
          error: String(error?.message || error).slice(0, 300)};
      }
      if (!out?.ok) {


        this.store.releaseUpload(jobId, job.renderHash);
        this.store.event(jobId, 'upload_failed', {by, code: out?.code || 'UPLOAD_FAILED',
          stage: out?.stage || '', error: String(out?.error || '').slice(0, 200)});
        return {ok: false, code: out?.code || 'UPLOAD_FAILED', stage: out?.stage || '',
          detail: out?.error || '成片没有传上去；没有提交任何稿件，可以重来。', state: job.state};
      }
      uploaded = out;
    } else {


      uploaded = null;
    }

    const moved = this.store.transition(jobId, job.state, 'uploading', {});
    if (!moved.ok) {
      if (typeof this.transfer === 'function') this.store.releaseUpload(jobId, job.renderHash);
      return {ok: false, code: moved.code};
    }


    this.store.markSubmitClicked(jobId, job.renderHash);
    this.store.event(jobId, 'submit_clicked', {by, dryRun: false,
      ...(uploaded ? {filename: uploaded.filename, chunks: uploaded.chunks} : {})});

    let outcome;
    try {
      outcome = await this.submit({job, store: this.store, by,
        ...(uploaded ? {uploaded} : {})});
    } catch (error) {


      this.store.finishUpload(jobId, job.renderHash, 'uncertain');
      this.store.transition(jobId, 'uploading', 'upload_uncertain',
        {errorCode: 'SUBMIT_RESULT_UNKNOWN', errorText: String(error?.message || error).slice(0, 300)});
      this.store.event(jobId, 'submit_unknown', {by, error: String(error?.message || error).slice(0, 300)});
      return {ok: false, code: 'SUBMIT_RESULT_UNKNOWN', state: 'upload_uncertain',
        detail: '提交结果未知，已停下等人核实；不会自动重投。'};
    }

    const bv = String(outcome?.bv || '');
    if (outcome?.ok && bv) {
      this.store.finishUpload(jobId, job.renderHash, 'submitted', bv);
      const done = this.store.transition(jobId, 'uploading', 'submitted', {bv});
      return {ok: true, bv, state: done.ok ? 'submitted' : 'uploading', note: '已投递（尚未确认发布）'};
    }

    this.store.finishUpload(jobId, job.renderHash, 'uncertain');
    this.store.transition(jobId, 'uploading', 'upload_uncertain',
      {errorCode: String(outcome?.code || 'SUBMIT_FAILED'), errorText: String(outcome?.error || '').slice(0, 300)});
    return {ok: false, code: String(outcome?.code || 'SUBMIT_FAILED'), state: 'upload_uncertain',
      detail: '提交未确认成功，已停在不确定状态，等人核实。'};
  }


  verify(jobId, {found = false, bv = '', by = '', evidence = ''} = {}) {
    const job = this.store.get(jobId);
    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND'};
    if (job.state !== 'upload_uncertain') return {ok: false, code: 'STUDIO_NOT_UNCERTAIN', state: job.state};
    if (!evidence) {

      return {ok: false, code: 'VERIFY_NEEDS_EVIDENCE', detail: '需要查到的证据才能裁定'};
    }
    const to = found ? 'submitted' : 'rejected';
    const done = this.store.transition(jobId, 'upload_uncertain', to, found ? {bv} : {});
    if (!done.ok) return done;
    this.store.finishUpload(jobId, job.renderHash, found ? 'submitted' : 'rejected', bv);
    this.store.event(jobId, 'verify', {found, bv, by, evidence: String(evidence).slice(0, 200)});
    return {ok: true, state: to, bv};
  }


  confirmPublished(jobId, {bv = '', evidence = '', by = ''} = {}) {
    const job = this.store.get(jobId);
    if (!job) return {ok: false, code: 'STUDIO_JOB_NOT_FOUND'};
    if (!evidence) return {ok: false, code: 'VERIFY_NEEDS_EVIDENCE'};
    const done = this.store.transition(jobId, 'submitted', 'published', {bv: bv || job.bv});
    if (!done.ok) return done;
    this.store.event(jobId, 'published', {bv: bv || job.bv, by, evidence: String(evidence).slice(0, 200)});
    return {ok: true, state: 'published'};
  }
}

export {randomUUID};
