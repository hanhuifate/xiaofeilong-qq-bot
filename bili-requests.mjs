


import { randomUUID } from 'node:crypto';


const REQUEST_STATES = ['pending', 'approved', 'rejected', 'queued', 'watched', 'failed', 'expired'];

export class BiliVideoRequests {


  constructor({ db = null, watch = null, inbox = null, whitelist = [], notifyOwner = null,
    now = () => Date.now(), dailyLimit = 10, timeoutMs = 10000, settleMs = 600000, settleStepMs = 5000 } = {}) {
    this.db = db;
    this.watch = watch;
    this.inbox = inbox;
    this.whitelist = new Set((Array.isArray(whitelist) ? whitelist : []).map(String));
    this.notifyOwner = notifyOwner;
    this.now = now;
    this.dailyLimit = Math.max(1, Number(dailyLimit) || 10);
    this.timeoutMs = Number(timeoutMs) || 10000;
    this.settleMs = Math.max(1, Number(settleMs) || 600000);
    this.settleStepMs = Math.max(1, Number(settleStepMs) || 5000);
    this.lastError = '';
    this.ensure();
  }

  ensure() {
    if (!this.db) return this;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bili_requests(
        id TEXT PRIMARY KEY,
        -- requester: 谁提的。kind 区分来源渠道，channel 是落库时的具体位置（群号/私聊）
        requester_kind TEXT NOT NULL DEFAULT 'group',
        requester_id TEXT NOT NULL DEFAULT '',
        requester_name TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL DEFAULT '',
        -- 申请内容：要么点名一个 bvid，要么只是"想看你最近看的"
        bvid TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        want TEXT NOT NULL DEFAULT 'watch',
        reason TEXT NOT NULL DEFAULT '',
        -- 审批
        status TEXT NOT NULL DEFAULT 'pending',
        auto_approved INTEGER NOT NULL DEFAULT 0,
        decided_by TEXT NOT NULL DEFAULT '',
        decided_at INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        -- 执行与回执
        watch_receipt TEXT NOT NULL DEFAULT '',
        reply_state TEXT NOT NULL DEFAULT 'none',
        reply_receipt TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        source_message_id TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bili_requests_status ON bili_requests(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS bili_requests_requester ON bili_requests(requester_id, created_at DESC);
      -- 幂等：同一个人对同一条消息只产生一个申请
      CREATE UNIQUE INDEX IF NOT EXISTS bili_requests_dedupe ON bili_requests(requester_id, source_message_id)
        WHERE source_message_id <> '';
    `);
    return this;
  }


  #canAutoApprove(requesterId) {
    return this.whitelist.has(String(requesterId));
  }


  #canDmReply(requesterId) {
    if (!this.inbox || typeof this.inbox.replyDm !== 'function') return false;
    try {
      const talker = String(requesterId);
      const row = this.db?.prepare("SELECT COUNT(*) n FROM bili_dm_messages WHERE talker_id=? AND direction='in'").get(talker);
      return Number(row?.n) > 0;
    } catch { return false; }
  }


  request({ requesterKind = 'group', requesterId = '', requesterName = '', channel = '',
    bvid = '', title = '', want = 'watch', reason = '', sourceMessageId = '' } = {}) {
    const id = String(requesterId || '').trim();
    if (!id) throw Error('BILI_REQUESTER_REQUIRED');
    if (!['watch', 'watch-any'].includes(want)) throw Error('BILI_REQUEST_WANT_INVALID');
    if (want === 'watch' && !/^BV[0-9A-Za-z]{10}$/.test(String(bvid || ''))) throw Error('BILI_REQUEST_BVID_INVALID');
    const at = this.now();
    if (!this.db) return { id: randomUUID(), status: 'pending', autoApproved: false, duplicate: false };


    if (sourceMessageId) {
      const existed = this.db.prepare('SELECT id,status FROM bili_requests WHERE requester_id=? AND source_message_id=?')
        .get(id, String(sourceMessageId));
      if (existed) return { id: existed.id, status: existed.status, autoApproved: false, duplicate: true };
    }
    const auto = this.#canAutoApprove(id);
    const status = auto ? 'approved' : 'pending';
    const requestId = randomUUID();
    this.db.prepare(`INSERT INTO bili_requests(id,requester_kind,requester_id,requester_name,channel,bvid,title,want,reason,
        status,auto_approved,source_message_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(requestId, String(requesterKind).slice(0, 20), id, String(requesterName).slice(0, 60),
        String(channel).slice(0, 60), String(bvid || '').slice(0, 20), String(title).slice(0, 160),
        want, String(reason).slice(0, 200), status, auto ? 1 : 0, String(sourceMessageId).slice(0, 80), at, at);
    if (!auto && typeof this.notifyOwner === 'function') {

      Promise.resolve(this.notifyOwner({ id: requestId, requesterId: id, requesterName, bvid, title, want }))
        .catch(() => {});
    }
    return { id: requestId, status, autoApproved: auto, duplicate: false };
  }


  decide(id, approve, { by = 'owner', note = '' } = {}) {
    if (!this.db) throw Error('BILI_REQUESTS_DB_REQUIRED');
    const row = this.db.prepare('SELECT * FROM bili_requests WHERE id=?').get(String(id));
    if (!row) throw Error('BILI_REQUEST_NOT_FOUND');
    if (!['pending', 'approved', 'rejected'].includes(row.status)) {
      throw Error('BILI_REQUEST_ALREADY_EXECUTED');
    }
    const status = approve ? 'approved' : 'rejected';
    this.db.prepare('UPDATE bili_requests SET status=?,decided_by=?,decided_at=?,note=?,updated_at=? WHERE id=?')
      .run(status, String(by).slice(0, 40), this.now(), String(note).slice(0, 200), this.now(), String(id));
    return { id: String(id), status };
  }


  async execute({ limit = 3 } = {}) {
    const result = { ok: true, executed: 0, watched: 0, replied: 0, failed: 0, uncertain: 0, skipped: 0, details: [] };
    if (!this.db) return { ...result, ok: false, error: 'BILI_REQUESTS_DB_REQUIRED' };
    const rows = this.db.prepare("SELECT * FROM bili_requests WHERE status='approved' ORDER BY created_at LIMIT ?")
      .all(Math.max(1, Math.min(20, limit)));
    for (const row of rows) {
      result.executed++;
      const detail = { id: row.id, bvid: row.bvid, want: row.want };

      if (this.watch && typeof this.watch.start === 'function') {
        try {
          const started = row.want === 'watch'
            ? await this.watch.start({ count: 1, bvids: [row.bvid], source: 'request', chat: row.channel })
            : await this.watch.start({ count: 1, source: 'request', chat: row.channel });


          if (!started?.ok && started?.reason === 'running') {
            detail.skippedReason = 'watch-busy';
            result.skipped++;
            result.details.push(detail);
            continue;
          }
          const settled = started?.ok ? await this.#settle(row.bvid) : { state: '' };


          if (settled.state === 'timeout' || settled.state === 'unreadable') {
            detail.skippedReason = 'watch-unsettled';
            if (settled.state === 'unreadable') detail.watchSettled = settled.state;
            result.skipped++;
            result.details.push(detail);
            continue;
          }
          const ok = !!started?.ok && settled.state !== 'failed';
          detail.watchOk = ok;
          if (settled.state) detail.watchSettled = settled.state;
          this.db.prepare('UPDATE bili_requests SET status=?,watch_receipt=?,error=?,updated_at=? WHERE id=?')
            .run(ok ? 'watched' : 'failed', String(started?.id || '').slice(0, 80),
              ok ? '' : String(started?.reason || started?.message || settled.error || '').slice(0, 160), this.now(), row.id);
          if (ok) result.watched++; else result.failed++;
        } catch (error) {
          detail.watchError = String(error?.message || error).slice(0, 160);
          this.db.prepare("UPDATE bili_requests SET status='failed',error=?,updated_at=? WHERE id=?")
            .run(detail.watchError, this.now(), row.id);
          result.failed++;
        }
      } else {

        detail.skippedReason = 'watch-unavailable';
        result.skipped++;
      }

      const fresh = this.db.prepare('SELECT * FROM bili_requests WHERE id=?').get(row.id);
      detail.reply = await this.#reply(fresh);
      if (detail.reply.state === 'sent') result.replied++;
      else if (detail.reply.state === 'uncertain') result.uncertain++;
      result.details.push(detail);
    }
    return result;
  }


  async #settle(bvid) {
    if (typeof this.watch?.status !== 'function') return { state: '' };
    const step = Math.max(1, Number(this.settleStepMs) || 5000);
    const rounds = Math.max(1, Math.ceil(this.settleMs / step));
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let i = 0; i < rounds; i++) {
      let status = null;
      try { status = this.watch.status(); }
      catch (error) { return { state:'unreadable', error:String(error?.message || error).slice(0,160) }; }
      if (!status?.running) {
        const rows = Array.isArray(status?.results) ? status.results : [];
        const hit = bvid ? rows.find(r => String(r?.bvid || '') === String(bvid)) : rows[rows.length - 1];
        if (hit && hit.ok === false) {
          return { state: 'failed', error: String(hit.error || hit.reason || '抓取没完成').slice(0, 160) };
        }
        return { state: 'ok' };
      }
      if (i < rounds - 1) await pause(step);
    }
    return { state: 'timeout', error: '抓取还没结束' };
  }


  async #reply(row) {
    if (!row) return { state: 'skipped', reason: 'not-found' };
    const watched = row.status === 'watched';
    const text = watched
      ? `你让我看的那个我看了${row.bvid ? '（' + row.bvid + '）' : ''}，有想聊的接着说。`
      : `你那个申请我收到了，但这次没看成${row.error ? '：' + String(row.error).slice(0, 60) : '，回头再试'}。`;

    if (this.#canDmReply(row.requester_id)) {
      try {
        const out = await this.inbox.replyDm({ talkerId: row.requester_id, text, reason: '答复视频申请', source: 'request' });
        const state = out?.state === 'sent' ? 'sent' : out?.state === 'unknown' ? 'uncertain' : 'failed';
        this.db.prepare('UPDATE bili_requests SET reply_state=?,reply_receipt=?,updated_at=? WHERE id=?')
          .run(state, String(out?.msg_key || '').slice(0, 80), this.now(), row.id);
        return { state, via: 'dm', receipt: String(out?.msg_key || '') };
      } catch (error) {
        const message = String(error?.message || error);
        const state = /BILI_HTTP_5\d\d|timeout|TIMEOUT|network/i.test(message) ? 'uncertain' : 'failed';
        this.db.prepare('UPDATE bili_requests SET reply_state=?,error=?,updated_at=? WHERE id=?')
          .run(state, message.slice(0, 160), this.now(), row.id);
        return { state, via: 'dm', error: message.slice(0, 160) };
      }
    }

    this.db.prepare("UPDATE bili_requests SET reply_state='none',updated_at=? WHERE id=?").run(this.now(), row.id);
    return { state: 'none', reason: 'no-reply-channel', text };
  }


  requests({ status = '', requesterId = '', limit = 20 } = {}) {
    if (!this.db) return [];
    const where = []; const args = [];
    if (status) { where.push('status=?'); args.push(String(status)); }
    if (requesterId) { where.push('requester_id=?'); args.push(String(requesterId)); }
    return this.db.prepare(`SELECT * FROM bili_requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at DESC LIMIT ?`).all(...args, Math.max(1, Math.min(100, limit)));
  }

  pending() { return this.requests({ status: 'pending', limit: 50 }); }


  setWhitelist(list) {
    const next = [...new Set((Array.isArray(list) ? list : []).map((x) => String(x).trim()).filter(Boolean))];
    this.whitelist = new Set(next);
    return { whitelist: next };
  }

  status() {
    const count = (status) => this.db
      ? Number(this.db.prepare('SELECT COUNT(*) n FROM bili_requests WHERE status=?').get(status)?.n) || 0
      : 0;
    return {
      pending: count('pending'), approved: count('approved'), rejected: count('rejected'),
      watched: count('watched'), failed: count('failed'),
      whitelist: [...this.whitelist],
      watchAvailable: !!(this.watch && typeof this.watch.start === 'function'),
      dmAvailable: !!this.inbox,
      lastError: this.lastError || null,
    };
  }
}

export default BiliVideoRequests;
