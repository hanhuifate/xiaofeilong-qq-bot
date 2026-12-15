


import {PublishGate} from './studio-publish.mjs';


export function createPublisher({store, root, session = null, submit = null, transfer = null,
  probe = null, expectedMid = null, tid = 0, now = () => Date.now()}) {
  const gate = new PublishGate({store, root, session, submit, transfer, probe, tid, now});


  return async function publish({job} = {}) {
    if (!job?.id) return {result: 'failed', code: 'PUBLISH_NO_JOB'};


    const ready = await gate.preflight(job.id, {expectedMid});
    if (!ready.ok) {
      const failed = ready.failed || [];

      const code = failed.includes('account-is-self') ? 'PUBLISH_ACCOUNT_MISMATCH'
        : failed.includes('assets-basis-ok') ? 'PUBLISH_ASSET_BASIS_INSUFFICIENT'
          : failed.includes('not-already-submitted') ? 'PUBLISH_ALREADY_SUBMITTED'
            : failed.includes('submission-fields-ok') ? 'PUBLISH_FIELDS_MISSING'
              : 'PUBLISH_PREFLIGHT_FAILED';
      return {result: 'waiting', code,
        note: `这些项没过：${failed.join('、')}`,
        checks: ready.checks};
    }


    if (typeof gate.submit !== 'function') {
      return {result: 'failed', code: 'SUBMIT_IMPL_MISSING',
        error: '还没有接上真实提交器；本次没有点击提交、也没有占用投稿记录'};
    }


    const prepared = await gate.prepare(job.id, {by: job.approvedBy || 'approval', expectedMid});
    if (!prepared.ok) {
      return {result: 'waiting', code: prepared.code || 'PUBLISH_PREPARE_FAILED',
        note: (prepared.failed || []).join('、'), checks: prepared.checks};
    }

    const out = await gate.commit(job.id, {nonce: prepared.nonce, approved: true,
      by: job.approvedBy || 'approval', expectedMid});

    if (out.ok) return {result: 'moved', bv: out.bv || '', state: out.state};

    if (out.state === 'upload_uncertain' || out.code === 'SUBMIT_RESULT_UNKNOWN'
      || out.code === 'SUBMIT_FAILED') {
      return {result: 'uncertain', code: out.code || 'SUBMIT_RESULT_UNKNOWN',
        note: '提交结果未知，已停下等人核实；不会自动重投。'};
    }
    if (out.code === 'SUBMIT_IMPL_MISSING' || out.code === 'PUBLISH_NOT_CONFIGURED') {
      return {result: 'failed', code: out.code, error: out.detail || ''};
    }


    if (out.code === 'UPLOAD_FAILED') {
      return {result: 'failed', code: 'UPLOAD_FAILED', stage: out.stage || '',
        error: out.detail || '成片没传上去；没有提交任何稿件，可以重来。'};
    }

    return {result: 'waiting', code: out.code || 'PUBLISH_WAITING', note: out.detail || ''};
  };
}
