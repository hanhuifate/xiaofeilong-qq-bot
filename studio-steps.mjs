


import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';


const run = (file, args, opts = {}) => promisify(execFile)(file, args, {windowsHide: true, ...opts});


function toolPaths(cfg = {}) {
  return {
    ffmpeg: cfg.ffmpeg || process.env.STUDIO_FFMPEG || 'ffmpeg',
    ffprobe: cfg.ffprobe || process.env.STUDIO_FFPROBE || 'ffprobe'
  };
}

async function probe(file, cfg) {
  const {ffprobe} = toolPaths(cfg);
  try {
    const {stdout} = await run(ffprobe, ['-v', 'error', '-print_format', 'json',
      '-show_format', '-show_streams', file], {timeout: 30000, maxBuffer: 8 * 1024 * 1024});
    const info = JSON.parse(stdout);
    const video = (info.streams || []).find(s => s.codec_type === 'video');
    const audio = (info.streams || []).find(s => s.codec_type === 'audio');
    return {
      ok: true,
      durationS: Number(info.format?.duration) || 0,
      bytes: Number(info.format?.size) || 0,
      width: Number(video?.width) || 0, height: Number(video?.height) || 0,
      hasVideo: !!video, hasAudio: !!audio
    };
  } catch (error) {
    return {ok: false, code: 'STUDIO_PROBE_FAILED', error: String(error?.message || error)};
  }
}


function inside(dir, target) {
  const rel = path.relative(dir, path.resolve(String(target)));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}


function stageAsset(asset, dir, store, jobId) {
  const src = String(asset?.path || '');
  if (!src) return {ok: false, code: 'ASSET_NO_PATH'};
  if (!fs.existsSync(src)) return {ok: false, code: 'ASSET_SOURCE_MISSING'};
  if (inside(dir, src)) {
    const st = fs.statSync(src);
    return {ok: true, path: path.resolve(src), bytes: Number(asset.bytes) || st.size, staged: false};
  }
  const dest = path.join('assets', path.basename(src));
  const full = path.join(dir, dest);
  try {
    fs.mkdirSync(path.dirname(full), {recursive: true});

    if (fs.existsSync(full)) {
      const stamp = shortHash(src + fs.statSync(src).size);
      const ext = path.extname(src);
      const alt = path.join('assets', `${path.basename(src, ext)}-${stamp}${ext}`);
      const altFull = path.join(dir, alt);
      if (!fs.existsSync(altFull)) fs.copyFileSync(src, altFull);
      return {ok: true, path: altFull, bytes: fs.statSync(altFull).size, staged: true};
    }
    fs.copyFileSync(src, full);
    return {ok: true, path: full, bytes: fs.statSync(full).size, staged: true};
  } catch (error) {
    store.event(jobId, 'asset_stage_failed', {src, code: String(error?.code || 'STAGE_FAILED')});
    return {ok: false, code: String(error?.code || 'STAGE_FAILED')};
  }
}

function shortHash(text) {

  let h = 0;
  for (const ch of String(text)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h.toString(16).slice(0, 8);
}


export function createStudioSteps({root, workspace, cfg = {}, deps = {}} = {}) {
  const tool = toolPaths(cfg);
  const limits = cfg.limits || {};


  const collectAssets = deps.assets || (async ({job, dir}) => {

    return {result: 'waiting', note: 'asset-provider-missing', assets: []};
  });

  const renderVideo = deps.render || (async ({job, dir}) => {
    return {result: 'failed', code: 'STUDIO_RENDERER_MISSING',
      note: '没有配置渲染器（config.performance.studio.renderer）'};
  });

  const makeCover = deps.draw || (async () => ({result: 'waiting', note: 'cover-provider-missing'}));


  const publishJob = deps.publish || null;

  const selfReview = deps.review || (async ({job, dir, frames = []}) => {
    return {result: 'waiting', note: 'reviewer-missing', frames};
  });


  const craft = deps.craft || null;


  const finishRender = async ({job, dir, store, videoPath, elapsedMs = 0, renderer = ''}) => {
    const video = videoPath;
    if (!inside(dir, video)) {
      store.step(job.id, 'render', {state: 'failed', output: {code: 'STUDIO_RENDER_OUTSIDE_DIR', path: video}});
      return {result: 'failed', code: 'STUDIO_RENDER_OUTSIDE_DIR'};
    }
    const info = await probe(video, cfg);
    if (!info.ok) {
      store.step(job.id, 'render', {state: 'failed', output: {code: info.code}});
      return {result: 'failed', code: info.code, note: info.error};
    }
    if (!info.bytes || !info.hasVideo) {
      store.step(job.id, 'render', {state: 'failed', output: {code: 'STUDIO_RENDER_EMPTY', ...info}});
      return {result: 'failed', code: 'STUDIO_RENDER_EMPTY',
        note: `bytes=${info.bytes} video=${info.hasVideo}`};
    }
    const hash = await fileHash(video);
    store.step(job.id, 'render', {state: 'ok',
      output: {path: video, ...info, hash, elapsedMs, renderer}});
    store.addAsset(job.id, {role: 'final', kind: 'video', path: video, bytes: info.bytes,
      source: renderer === 'crafted' ? 'self_crafted' : 'self_render', basis: 'self_authored'});
    const moved = store.transition(job.id, 'rendering', 'reviewing',
      {videoPath: video, videoBytes: info.bytes, durationS: info.durationS, renderHash: hash,
        meta: {...(job.meta || {}), renderElapsedMs: elapsedMs || 0, renderer}});


    return moved.ok ? {result: 'moved', note: `hash=${hash.slice(0, 12)}`}
      : {result: 'failed', note: moved.code};
  };


  const crafting = async ({job, dir, store, worker}) => {


    const heavy = await worker.heavy('craft', () => craft({job, dir, store}));
    const made = heavy?.ok
      ? (heavy.result || {})
      : {ok: false, reason: heavy?.code || 'STUDIO_HEAVY_FAILED',
        error: heavy?.error || '', steps: [], missing: [], scenes: [],
        modelsTried: [], trustworthy: false, rendered: false, verdict: null};


    const judged = !!made?.verdict;
    const verdict = made?.verdict || null;
    const done = !!(made?.ok && made?.trustworthy && verdict?.verdict === 'pass' && made?.rendered);

    const stepCount = Array.isArray(made?.steps) ? made.steps.length : (Number(made?.steps) || 0);
    const sceneCount = Array.isArray(made?.scenes) ? made.scenes.length : (Number(made?.scenes) || 0);
    store.event(job.id, 'crafted', {
      ok: !!made?.ok, done, reason: made?.reason || '',
      steps: stepCount, modelsTried: made?.modelsTried || [],
      verdict: verdict?.verdict || '', judged,


      wrapUp: made?.wrapUp || null,
      missing: made?.missing || [],
      trustworthy: !!made?.trustworthy, scenes: sceneCount
    });
    if (!done) {


      const why = judged
        ? String(verdict.why || '').slice(0, 4000)


        : (made?.wrapUp?.verdictDenied
          ? `她想交判断，但授权把这一步拦下了（${made.wrapUp.verdictDenied}）：`
            + `这一轮没跑完（${made?.reason || '未知原因'}）。`
          : `这一轮没跑完（${made?.reason || '未知原因'}），她还没交判断`);

      const fix = judged ? String(verdict.fix || '').slice(0, 2000) : '';
      store.step(job.id, 'craft', {state: 'failed',
        output: {reason: made?.reason, verdict: verdict?.verdict || '', judged,
          missing: made?.missing || [], why, fix}});


      const blocked = stepCount === 0 && !judged;
      const back = store.transition(job.id, 'rendering', 'revising',
        {reviewNotes: [...(job.reviewNotes || []), {
          round: (job.reviewNotes || []).length + 1, at: Date.now(),
          verdict: verdict?.verdict || '', judged, fix, blocked,


          why,
          reasons: [why, ...(made?.missing || []).map(m => `缺：${m}`)].slice(0, 6)}]});
      return back.ok ? {result: 'moved', note: 'craft-incomplete'}
        : {result: 'failed', note: back.code};
    }
    store.step(job.id, 'craft', {state: 'ok',
      output: {steps: stepCount, scenes: sceneCount,
        usage: made.usage, rendered: made.rendered}});
    return await finishRender({job, dir, store, cfg, videoPath: made.rendered,
      elapsedMs: 0, renderer: 'crafted'});
  };

  return {


    approved: async ({job, store, worker}) => {
      const moved = store.transition(job.id, 'approved', 'briefing', {});
      return moved.ok ? {result: 'moved'} : {result: 'failed', note: moved.code};
    },


    briefing: async ({job, store, worker}) => {
      const handler = deps.brief;
      if (typeof handler !== 'function') return {result: 'waiting', note: 'brief-provider-missing'};
      const out = await handler({job, store, worker});
      if (!out?.brief) return {result: 'waiting', note: 'brief-empty'};


      const patch = {brief: String(out.brief).slice(0, 4000)};
      if (String(out.title || '').trim()) patch.title = String(out.title).trim().slice(0, 80);
      if (out.plan && typeof out.plan === 'object') patch.plan = out.plan;

      const tags = (Array.isArray(out.tags) ? out.tags : [])
        .map(t => String(t || '').trim()).filter(Boolean).slice(0, 10);
      if (tags.length) patch.tags = tags;
      const moved = store.transition(job.id, 'briefing', 'producing', patch);
      return moved.ok ? {result: 'moved'} : {result: 'failed', note: moved.code};
    },


    producing: async ({job, dir, store, worker}) => {
      const step = store.step(job.id, 'assets', {state: 'running', inputHash: String(job.brief || job.idea).slice(0, 64)});
      const collected = await collectAssets({job, dir, store, worker, cfg});
      const assets = Array.isArray(collected?.assets) ? collected.assets : [];
      let registered = 0;
      let rejected = 0;
      for (const asset of assets) {
        const staged = stageAsset(asset, dir, store, job.id);
        if (!staged.ok) { rejected++; continue; }
        const added = store.addAsset(job.id, {...asset, path: staged.path, bytes: staged.bytes});
        if (added.ok) registered++;
        else { rejected++; store.event(job.id, 'asset_rejected', {path: staged.path, why: added.code}); }
      }
      if (collected?.result === 'waiting') {


        const needsAssets = typeof deps.needsAssets === 'function'
          ? deps.needsAssets({job, cfg}) === true
          : job.meta?.rendererNeedsAssets === true;
        if (!needsAssets) {
          store.event(job.id, 'assets_not_required', {
            why: '渲染器声明不需要外部素材', renderer: String(cfg.renderer || ''),
            providerNote: collected.note || ''});
          store.step(job.id, 'assets', {state: 'ok',
            output: {registered: 0, rejected, note: 'renderer-needs-no-assets', providerNote: collected.note || ''}});
          const moved = store.transition(job.id, 'producing', 'rendering', {});
          return moved.ok ? {result: 'moved', note: 'no-assets-needed'}
            : {result: 'failed', note: moved.code};
        }
        store.step(job.id, 'assets', {state: 'waiting', output: {note: collected.note, registered, rejected}});
        return {result: 'waiting', note: collected.note};
      }
      if (!registered) {

        store.step(job.id, 'assets', {state: 'failed', output: {registered, rejected, code: 'STUDIO_NO_ASSETS'}});
        return {result: 'waiting', note: rejected ? 'all-assets-rejected' : 'no-assets'};
      }
      store.step(job.id, 'assets', {state: 'ok', output: {registered, rejected}});
      const moved = store.transition(job.id, 'producing', 'rendering', {});
      return moved.ok ? {result: 'moved', note: `素材 ${registered} 条`} : {result: 'failed', note: moved.code};
    },


    reviewing: async ({job, dir, store, worker}) => {
      const assets = store.assets(job.id);
      const frames = assets.filter(a => /frame|still|cover/.test(a.kind || '')).map(a => a.path);


      const verdict = await selfReview({job, dir, frames, assets, store, worker,
        video: job.videoPath || '', durationS: Number(job.durationS) || 0,
        videoBytes: Number(job.videoBytes) || 0});


      const raw = verdict?.verdict ?? verdict?.decision ?? verdict?.result ?? null;
      const kind = (typeof raw === 'string') ? raw.trim() : '';
      const DECISIONS = {pass: 'pass', approve: 'pass', revise: 'revise', stop: 'stop'};
      const decided = DECISIONS[kind] || null;
      const isWaiting = !decided && ['waiting', ''].includes(kind);
      const isFailed = !decided && !isWaiting && ['failed', 'error'].includes(kind);


      const notes = [...(job.reviewNotes || []), {
        round: (job.reviewRounds || 0) + 1,
        at: Date.now(),

        verdict: decided || (isWaiting ? 'waiting' : 'unknown'),
        rawVerdict: typeof raw === 'string' ? raw.slice(0, 40) : (raw === null ? 'null' : typeof raw),
        reasons: Array.isArray(verdict?.reasons) ? verdict.reasons.slice(0, 6) : [],
        changed: String(verdict?.changed || '').slice(0, 200)
      }].slice(-10);


      const round = (job.reviewRounds || 0) + (decided ? 1 : 0);
      store.patch(job.id, {reviewNotes: notes, reviewRounds: round});
      const cap = Number(limits.maxReviewRounds) || 5;


      const decidedKinds = new Set(['pass', 'revise', 'stop']);
      const firstDecided = notes.slice().reverse().findIndex(n => decidedKinds.has(String(n.verdict)));
      const noVerdictStreak = firstDecided < 0 ? notes.length : firstDecided;

      if (decided === 'revise') {

        if (round >= cap) {
          const rejected = store.transition(job.id, 'reviewing', 'review_rejected',
            {errorCode: 'REVIEW_ROUNDS_EXCEEDED', errorText: `改了 ${cap} 轮仍不满意`});
          return rejected.ok ? {result: 'done', note: 'review-rounds-exceeded'} : {result: 'failed', note: rejected.code};
        }
        const back = store.transition(job.id, 'reviewing', 'revising', {});
        return back.ok ? {result: 'moved', note: 'revise'} : {result: 'failed', note: back.code};
      }
      if (decided === 'stop') {
        const done = store.transition(job.id, 'reviewing', 'review_rejected',
          {errorCode: 'SELF_REJECTED', errorText: String(verdict?.why || '她自己觉得不行').slice(0, 200)});
        return done.ok ? {result: 'done', note: 'self-rejected'} : {result: 'failed', note: done.code};
      }


      const noVerdictCap = Number(limits.maxNoVerdict) || Math.max(cap * 3, 12);
      if (noVerdictStreak >= noVerdictCap) {
        const stuck = store.transition(job.id, 'reviewing', 'review_rejected',
          {errorCode: 'REVIEW_NO_VERDICT', errorText: `连续 ${noVerdictStreak} 次没拿到结论（最近一次：${notes.at(-1)?.verdict}）`});
        return stuck.ok ? {result: 'done', note: 'review-no-verdict'} : {result: 'failed', note: stuck.code};
      }

      if (decided === 'pass') {
        const pass = store.transition(job.id, 'reviewing', 'final_review', {});
        return pass.ok ? {result: 'moved', note: 'pass'} : {result: 'failed', note: pass.code};
      }


      store.event(job.id, 'review_no_verdict', {
        round, kind: kind || '(empty)', failed: isFailed,
        reason: String(verdict?.reason || '').slice(0, 60),
        finishReason: String(verdict?.finishReason || '').slice(0, 20),
        note: String(verdict?.note || verdict?.error || '').slice(0, 200)
      });
      return {result: isFailed ? 'failed' : 'waiting',
        note: isFailed ? `review-failed:${kind}` : 'review-no-verdict',
        error: isFailed ? String(verdict?.error || verdict?.note || '').slice(0, 200) : ''};
    },


    revising: async ({job, store, worker}) => {


      const handler = deps.brief;
      const notes = Array.isArray(job.reviewNotes) ? job.reviewNotes : [];
      const last = notes.at(-1);
      const back = store.transition(job.id, 'revising', 'producing', {});
      if (!back.ok) return {result: 'failed', note: back.code};


      if (last?.judged) {
        store.event(job.id, 'revise_keep_skeleton',
          {round: last?.round || 0, why: last?.judged ? '她自己看过成片并交了判断' : '',
            fixChars: String(last?.fix || '').length});
        return {result: 'moved', note: 'revised-keep-skeleton'};
      }


      if (String(job?.meta?.renderer || '') === 'crafted') {
        store.event(job.id, 'revise_keep_skeleton_engine',
          {round: last?.round || 0, why: '引擎复核的是她自己渲的那版画面意见，稿子不重投胎',
            reasons: (last?.reasons || []).slice(0, 6).map(r => String(r).slice(0, 120)),
            keptScenes: (job?.plan?.scenes || []).length});
        return {result: 'moved', note: 'revised-keep-skeleton-engine'};
      }


      if (last?.blocked) {
        store.event(job.id, 'revise_blocked_noop',
          {round: last?.round || 0, why: String(last?.why || '').slice(0, 200),
            keptScenes: (job?.plan?.scenes || []).length});
        return {result: 'moved', note: 'revised-blocked-noop'};
      }
      if (typeof handler !== 'function') return {result: 'moved', note: 'revised-no-provider'};

      const fresh = store.get(job.id);
      const out = await handler({job: fresh, store, worker, feedback: {
        reasons: last?.reasons || [], changed: last?.changed || '', round: last?.round || 0,

        fix: last?.fix || '', why: last?.why || ''}});
      if (out?.result !== 'ok' || !out.brief) {


        store.event(job.id, 'revise_no_provider',
          {note: out?.note || '', code: out?.code || '', detail: String(out?.detail || '').slice(0, 160)});
        return {result: 'waiting', note: 'revise-rewrite-failed'};
      }
      const patch = {brief: String(out.brief).slice(0, 4000)};
      if (String(out.title || '').trim()) patch.title = String(out.title).trim().slice(0, 80);
      if (out.plan && typeof out.plan === 'object') patch.plan = out.plan;
      const tags = (Array.isArray(out.tags) ? out.tags : [])
        .map(t => String(t || '').trim()).filter(Boolean).slice(0, 10);
      if (tags.length) patch.tags = tags;
      store.patch(job.id, patch);
      store.event(job.id, 'revised', {round: last?.round || 0, scenes: (out.plan?.scenes || []).length});
      return {result: 'moved', note: 'revised'};
    },


    rendering: async ({job, dir, store, worker}) => {
      if (typeof craft === 'function') {
        return await crafting({job, dir, store, worker});
      }
      const step = store.step(job.id, 'render', {state: 'running', inputHash: String(job.brief || '').slice(0, 64)});
      const out = await worker.heavy('render', () => renderVideo({job, dir, store, cfg}));
      if (!out.ok) {
        store.step(job.id, 'render', {state: 'failed', output: {code: out.code, error: out.error}});
        return {result: 'failed', code: out.code, note: out.error};
      }


      const inner = out.result || {};
      if (inner.result === 'waiting') {
        store.step(job.id, 'render', {state: 'waiting',
          output: {code: inner.code || 'RENDER_WAITING', note: inner.note || '', missing: inner.missing || []}});
        return {result: 'waiting', code: inner.code || 'RENDER_WAITING', note: inner.note || ''};
      }
      if (inner.result === 'failed') {
        store.step(job.id, 'render', {state: 'failed', output: {code: inner.code, error: inner.error || ''}});
        return {result: 'failed', code: inner.code || 'RENDER_FAILED', note: inner.error || ''};
      }
      const video = inner.path;
      if (!video) {
        store.step(job.id, 'render', {state: 'failed', output: {code: 'STUDIO_RENDER_NO_OUTPUT'}});
        return {result: 'failed', code: 'STUDIO_RENDER_NO_OUTPUT'};
      }
      return await finishRender({job, dir, store, cfg, videoPath: video,
        elapsedMs: inner.elapsedMs || out.elapsedMs,
        renderer: inner.remotionDir ? 'remotion' : (cfg.renderer || 'injected')});
    },


    final_review: async ({job, dir, store, worker}) => {
      const blockers = store.blockersForPublish(job.id);
      if (blockers.length) {

        store.event(job.id, 'publish_blocked', {blockers});
        const back = store.transition(job.id, 'final_review', 'review_rejected',
          {errorCode: 'ASSET_BASIS_INSUFFICIENT',
            errorText: `有 ${blockers.length} 段素材的可用依据不足`});
        return back.ok ? {result: 'done', note: 'asset-basis-insufficient'} : {result: 'failed', note: back.code};
      }
      const cover = await makeCover({job, dir, store, cfg});
      const patch = {};


      if (cover?.path && inside(dir, cover.path)) {
        patch.coverPath = cover.path;
      } else {
        store.event(job.id, 'cover_unavailable', {
          result: cover?.result || 'none', code: cover?.code || '', note: cover?.note || ''});
      }
      const now = store.get(job.id);
      const moved = store.transition(job.id, 'final_review', 'publish_ready', patch);
      return moved.ok ? {result: 'moved', note: `title=${now.title || '(未命名)'}`} : {result: 'failed', note: moved.code};
    },


    publish_ready: async ({job, store, worker}) => {
      const blockers = store.blockersForPublish(job.id);
      if (blockers.length) {
        store.event(job.id, 'publish_blocked', {blockers});
        return {result: 'waiting', note: 'blockers-present'};
      }
      if (!job.videoPath || !job.renderHash) {
        return {result: 'waiting', note: 'no-render'};
      }
      const existing = store.uploadByRenderHash(job.renderHash);
      if (existing?.submitClicked) {

        store.event(job.id, 'publish_skipped', {why: 'render-already-submitted', state: existing.state});
        return {result: 'waiting', note: 'render-already-submitted'};
      }


      if (typeof publishJob !== 'function') {
        const already = store.events(job.id, 50).some(e => e.kind === 'publish_not_configured');
        if (!already) store.event(job.id, 'publish_not_configured', {why: 'publisher-missing'});
        return {result: 'waiting', note: 'publisher-missing'};
      }


      const preparedAlready = store.events(job.id, 50)
        .some(e => e.kind === 'publish_prepared' && e.data?.authority === 'approved-at-approval');
      if (!preparedAlready) {
        store.event(job.id, 'publish_prepared', {renderHash: job.renderHash,
          by: job.approvedBy || '', authority: 'approved-at-approval'});
      }


      const out = await worker.heavy('publish', () => publishJob({job: store.get(job.id), store, cfg}));
      if (!out.ok) {
        return {result: 'failed', code: out.code, note: out.error};
      }
      const res = out.result || {};
      if (res.result === 'waiting') {

        store.event(job.id, 'publish_waiting', {code: res.code || '', note: (res.note || '').slice(0, 200)});
        return {result: 'waiting', code: res.code, note: res.note};
      }
      if (res.result === 'uncertain') {

        return {result: 'waiting', code: res.code || 'SUBMIT_RESULT_UNKNOWN', note: res.note};
      }
      if (res.result === 'failed') {
        return {result: 'failed', code: res.code, note: res.error};
      }

      return {result: 'moved', note: `bv=${res.bv || '(未返回)'}`};
    }
  };
}


async function fileHash(file) {
  const {createHash} = await import('node:crypto');
  const hash = createHash('sha256');
  const stream = fs.createReadStream(file);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex').slice(0, 32);
}

export {probe, inside, toolPaths, stageAsset};
