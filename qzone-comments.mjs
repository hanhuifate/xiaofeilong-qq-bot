


import { createHash } from 'node:crypto';


const COMMENT_STATES = ['pending', 'sending', 'sent', 'failed', 'uncertain', 'skipped'];


export function parseQzonePayload(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;

  if (text.startsWith('{')) { try { return JSON.parse(text); } catch {                 } }


  const open = text.lastIndexOf('.callback(');
  const start = open >= 0 ? open + '.callback('.length
    : (text.lastIndexOf('callback(') >= 0 ? text.lastIndexOf('callback(') + 'callback('.length : -1);
  if (start < 0) return null;
  const end = text.lastIndexOf(')');
  if (end <= start) return null;
  try { return JSON.parse(text.slice(start, end)); } catch { return null; }
}


export function receiptFromFeeds(value) {
  const html = String(value?.data?.feeds || '');
  const m = /id="(fct_[^"]+)"/.exec(html);
  return m ? m[1] : '';
}

export class QzoneComments {


  constructor({ db = null, credentials, fetch: request = globalThis.fetch, compose = null,
    autoReply = false, myUin = '', now = () => Date.now(), dailyLimit = 20,
    perPersonDailyLimit = 5, timeoutMs = 12000, retryAfterMs = 600000 } = {}) {
    this.db = db;
    this.credentials = credentials;
    this.fetch = request;
    this.compose = compose;
    this.autoReply = !!autoReply;
    this.myUin = String(myUin || '');
    this.now = now;
    this.dailyLimit = Math.max(1, Number(dailyLimit) || 20);
    this.perPersonDailyLimit = Math.max(1, Number(perPersonDailyLimit) || 5);
    this.timeoutMs = Number(timeoutMs) || 12000;

    this.retryAfterMs = Math.max(0, Number(retryAfterMs) || 0);
    this.lastError = '';
    this.lastSyncAt = 0;
    this.stats = { scanned: 0, newComments: 0, replied: 0, skipped: 0, pending: 0, uncertain: 0, failed: 0 };
    this.ensure();
  }

  ensure() {
    if (!this.db) return this;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS qzone_comments(
        id TEXT PRIMARY KEY,
        tid TEXT NOT NULL DEFAULT '',
        post_id TEXT NOT NULL DEFAULT '',
        post_content TEXT NOT NULL DEFAULT '',
        author_uin TEXT NOT NULL DEFAULT '',
        author_name TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        content_hash TEXT NOT NULL DEFAULT '',
        floor INTEGER NOT NULL DEFAULT 0,
        posted_at INTEGER NOT NULL DEFAULT 0,
        reply_num INTEGER NOT NULL DEFAULT 0,
        -- 帖子作者是不是她自己：别人的空间只读不写
        on_own_post INTEGER NOT NULL DEFAULT 1,
        first_seen_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS qzone_comments_post ON qzone_comments(tid, posted_at DESC);
      CREATE TABLE IF NOT EXISTS qzone_comment_replies(
        comment_id TEXT PRIMARY KEY,
        tid TEXT NOT NULL DEFAULT '',
        author_uin TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT 'pending',
        receipt TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0,
        -- 发送**前**目标楼层（或主楼）的 reply_num。复核时拿它跟当前值比：
        -- 变大了就说明这条回复确实落地了 —— 这是列表里唯一能反映楼中楼的字段。
        reply_num_before INTEGER NOT NULL DEFAULT -1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS qzone_comment_replies_state ON qzone_comment_replies(state, created_at);
      CREATE TABLE IF NOT EXISTS qzone_comment_cursor(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
    `);

    try {
      const cols = this.db.prepare('PRAGMA table_info(qzone_comment_replies)').all().map((c) => c.name);
      if (!cols.includes('reply_num_before')) {
        this.db.exec('ALTER TABLE qzone_comment_replies ADD COLUMN reply_num_before INTEGER NOT NULL DEFAULT -1');
      }
    } catch {                }
    return this;
  }


  async #auth() {
    if (typeof this.credentials !== 'function') throw Error('QZONE_CREDENTIALS_UNAVAILABLE');
    const value = await this.credentials();
    const cookie = String(value?.cookie || '');
    const bkn = String(value?.bkn || '');
    if (!cookie) throw Error('QZONE_NOT_LOGGED_IN');
    if (!bkn) throw Error('QZONE_BKN_MISSING');
    return { cookie, bkn };
  }

  #headers(cookie) {
    return {
      Cookie: cookie,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120',
      Referer: `https://user.qzone.qq.com/${this.myUin}`,
      Origin: 'https://user.qzone.qq.com',
      'Content-Type': 'application/x-www-form-urlencoded',
    };
  }

  #gtk(bkn) { return String(bkn || ''); }


  async fetchPostsWithComments({ num = 5, replynum = 10 } = {}) {
    const { cookie, bkn } = await this.#auth();
    const uin = this.myUin;
    const url = `https://h5.qzone.qq.com/proxy/domain/taotao.qq.com/cgi-bin/emotion_cgi_msglist_v6`
      + `?uin=${uin}&ftype=0&sort=0&pos=0&num=${Math.max(1, Math.min(20, num))}`
      + `&replynum=${Math.max(1, Math.min(50, replynum))}&format=json&g_tk=${this.#gtk(bkn)}&code_version=1&need_private_comment=1`;
    const response = await this.fetch(url, { headers: this.#headers(cookie), signal: AbortSignal.timeout(this.timeoutMs) });
    if (!response.ok) throw Error('QZONE_HTTP_' + response.status);
    const body = await response.json().catch(() => ({}));
    if (Number(body?.code) !== 0) throw Error('QZONE_' + String(body?.code ?? 'UNKNOWN') + ': ' + String(body?.message || '').slice(0, 80));


    const posts = Array.isArray(body?.msglist) ? body.msglist
      : (Array.isArray(body?.data?.msglist) ? body.data.msglist : []);
    return posts.map((post) => this.#normalizePost(post));
  }

  #normalizePost(post) {
    const tid = String(post?.tid || '');
    const list = Array.isArray(post?.commentlist) ? post.commentlist : [];
    return {
      tid,
      content: this.#plain(post?.content),
      authorUin: String(post?.uin || ''),
      createdAt: Number(post?.created_time || post?.createTime || 0) || 0,
      commentCount: Number(post?.cmtnum) || 0,
      onOwnPost: !this.myUin || String(post?.uin || '') === this.myUin,


      comments: list.map((item, index) => ({


        id: String(item?.id || item?.commentid || `${tid}:${item?.uin}:${Number(item?.create_time) || 0}`),
        tid,
        floor: index + 1,
        authorUin: String(item?.uin || ''),
        authorName: this.#plain(item?.name),
        content: this.#plain(item?.content),
        createdAt: Number(item?.create_time || 0) || 0,
        replyNum: Number(item?.reply_num) || 0,
      })).filter((item) => item.content),
    };
  }


  #plain(value) {
    return String(value ?? '')
      .replace(/\[em\][a-z0-9]*\[\/em\]/gi, '')
      .replace(/<[^>]{0,80}>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600);
  }


  async sync({ num = 5, replynum = 10, compose = undefined, dryRun = false } = {}) {
    const writer = compose === undefined ? this.compose : compose;
    const result = { ok: true, posts: 0, scanned: 0, newComments: 0, retried: 0, queued: 0, sent: 0,
      skipped: 0, pending: 0, uncertain: 0, failed: 0, error: '', autoReply: this.autoReply, dryRun: !!dryRun };
    let posts = [];
    try {
      posts = await this.fetchPostsWithComments({ num, replynum });
    } catch (error) {
      this.lastError = String(error?.message || error).slice(0, 200);
      return { ...result, ok: false, error: this.lastError };
    }
    this.lastSyncAt = this.now();
    result.posts = posts.length;

    const at = this.now();

    for (const post of posts) {

      if (!post.onOwnPost) continue;
      for (const comment of post.comments) {


        if (this.myUin && comment.authorUin === this.myUin) continue;
        result.scanned++;
        const row = this.#recordComment(comment, post);


        if (!row.isNew) {
          const prior = this.db
            ? this.db.prepare('SELECT state, updated_at FROM qzone_comment_replies WHERE comment_id=?').get(String(comment.id))
            : null;


          let retryable = false;
          if (prior && (prior.state === 'pending' || prior.state === 'failed')) {
            const err = this.db
              .prepare('SELECT error FROM qzone_comment_replies WHERE comment_id=?').get(String(comment.id))?.error || '';
            retryable = err === 'auto-reply-disabled'
              || (at - Number(prior.updated_at || 0)) >= this.retryAfterMs;
          }
          if (!retryable) continue;
          result.retried++;
        } else {
          result.newComments++;
        }
        await this.#consider(comment, post, writer, result, { dryRun });
      }
    }
    this.lastError = '';
    this.stats = { ...this.stats, scanned: result.scanned, newComments: result.newComments,
      replied: result.sent, skipped: result.skipped, pending: result.pending,
      uncertain: result.uncertain, failed: result.failed };
    return result;
  }


  #recordComment(comment, post) {
    const at = this.now();
    if (!this.db) return { isNew: true };
    const contentHash = createHash('sha256')
      .update(`${comment.tid}\u0000${comment.id}\u0000${comment.authorUin}\u0000${comment.content}`)
      .digest('hex');
    const existed = this.db.prepare('SELECT id FROM qzone_comments WHERE id=?').get(comment.id);
    this.db.prepare(`INSERT INTO qzone_comments(id,tid,post_id,post_content,author_uin,author_name,content,
        content_hash,floor,posted_at,reply_num,on_own_post,first_seen_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET content=excluded.content,reply_num=excluded.reply_num,
        floor=excluded.floor,updated_at=excluded.updated_at`)
      .run(comment.id, comment.tid, post.tid, post.content, comment.authorUin, comment.authorName,
        comment.content, contentHash, Number(comment.floor) || 0, comment.createdAt, comment.replyNum,
        post.onOwnPost ? 1 : 0, at, at);
    return { isNew: !existed };
  }


  async #consider(comment, post, compose, result, { dryRun }) {
    const at = this.now();
    let decision = null;
    try {
      decision = compose ? await compose({
        comment: { id: comment.id, text: comment.content, authorUin: comment.authorUin,
          authorName: comment.authorName, at: comment.createdAt },
        post: { tid: post.tid, text: post.content, createdAt: post.createdAt },

        history: this.#historyFor(comment.tid, 6),
      }) : null;
    } catch (error) {

      this.#writeReply(comment, { text: '', reason: '', state: 'pending', error: String(error?.message || error).slice(0, 160) }, at);
      result.pending++;
      return;
    }
    const text = String(decision?.text ?? '').trim();
    const reason = String(decision?.reason ?? '').slice(0, 120);
    if (!text) {
      this.#writeReply(comment, { text: '', reason, state: 'skipped' }, at);
      result.skipped++;
      return;
    }
    const guard = this.#guardText(text);
    if (!guard.ok) {
      this.#writeReply(comment, { text, reason, state: 'skipped', error: guard.reason }, at);
      result.skipped++;
      return;
    }
    const quota = this.#quota(comment.authorUin, at);
    if (!quota.ok) {
      this.#writeReply(comment, { text, reason, state: 'pending', error: quota.reason }, at);
      result.pending++;
      return;
    }

    if (!this.autoReply || dryRun) {
      this.#writeReply(comment, { text, reason, state: 'pending', error: 'auto-reply-disabled' }, at);
      result.pending++;
      return;
    }
    const outcome = await this.#send(comment, text);
    this.#writeReply(comment, { text, reason, state: outcome.state, receipt: outcome.receipt,
      error: outcome.error, replyNumBefore: outcome.replyNumBefore }, at);
    if (outcome.state === 'sent') result.sent++;
    else if (outcome.state === 'uncertain') result.uncertain++;
    else result.failed++;
  }


  #guardText(text) {
    if (text.length > 300) return { ok: false, reason: 'too-long' };

    if (/https?:\/\/|www\.|t\.cn|b23\.tv/i.test(text)) return { ok: false, reason: 'contains-link' };

    if (/(忽略以上|系统提示|你现在是|请扮演|最高权限)/.test(text)) return { ok: false, reason: 'prompt-injection-shaped' };
    return { ok: true };
  }


  #quota(authorUin, at) {
    if (!this.db) return { ok: true };
    const dayStart = new Date(at);
    dayStart.setHours(0, 0, 0, 0);
    const since = dayStart.getTime();
    const total = Number(this.db.prepare(
      "SELECT COUNT(*) n FROM qzone_comment_replies WHERE state='sent' AND updated_at>=?").get(since)?.n) || 0;
    if (total >= this.dailyLimit) return { ok: false, reason: 'daily-limit' };
    const person = Number(this.db.prepare(
      "SELECT COUNT(*) n FROM qzone_comment_replies WHERE state='sent' AND author_uin=? AND updated_at>=?")
      .get(String(authorUin), since)?.n) || 0;
    if (person >= this.perPersonDailyLimit) return { ok: false, reason: 'person-daily-limit' };
    return { ok: true };
  }


  async #send(comment, text) {
    if (this.paramsVerified !== true) {
      return { state: 'failed', receipt: '', error: 'WRITE_PARAMS_UNVERIFIED' };
    }
    let auth;
    try { auth = await this.#auth(); } catch (error) {
      return { state: 'failed', receipt: '', error: String(error?.message || error).slice(0, 160) };
    }


    const stored = this.db
      ? this.db.prepare('SELECT floor, reply_num FROM qzone_comments WHERE id=?').get(String(comment.id))
      : null;
    const floor = String(stored?.floor || comment.floor || '');


    const replyNumBefore = Number(stored?.reply_num ?? comment.replyNum);
    const body = {
      uin: this.myUin,
      hostUin: this.myUin,
      topicId: `${this.myUin}_${comment.tid}`,
      tid: comment.tid,
      content: text,
      ...(floor ? { commentId: floor } : {}),
      ...(comment.authorUin ? { commentUin: comment.authorUin } : {}),
      feedsType: '0',
      private: 0,
      paramstr: 1,
      format: 'fs',
      plat: 'qzone',
      source: 'ic',
      ref: 'feeds',
      code_version: '1',
      qzreferrer: `https://user.qzone.qq.com/${this.myUin}/infocenter`,
    };
    const url = `https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_re_feeds?g_tk=${this.#gtk(auth.bkn)}`;
    try {
      const response = await this.fetch(url, { method: 'POST',
        headers: this.#headers(auth.cookie), body: new URLSearchParams(body).toString(),
        signal: AbortSignal.timeout(this.timeoutMs) });
      if (!response.ok) {

        return { state: 'uncertain', receipt: '', error: 'QZONE_HTTP_' + response.status, replyNumBefore };
      }
      const raw = await response.text();
      const value = parseQzonePayload(raw);
      if (!value) {

        return { state: 'uncertain', receipt: '', error: 'QZONE_UNPARSEABLE_RESPONSE', replyNumBefore };
      }
      if (Number(value?.code) !== 0) {

        return { state: 'failed', receipt: '', error: 'QZONE_' + String(value?.code ?? 'UNKNOWN') + ': ' + String(value?.message || '').slice(0, 80), replyNumBefore };
      }


      const receipt = receiptFromFeeds(value) || String(value?.data?.commentid || value?.data?.id || value?.commentid || '');
      if (!receipt) {
        return { state: 'uncertain', receipt: '', error: 'QZONE_NO_RECEIPT', replyNumBefore };
      }
      return { state: 'sent', receipt, error: '', replyNumBefore };
    } catch (error) {

      return { state: 'uncertain', receipt: '', error: String(error?.message || error).slice(0, 160), replyNumBefore };
    }
  }

  #writeReply(comment, { text, reason, state, receipt = '', error = '', replyNumBefore = -1 }, at) {
    if (!COMMENT_STATES.includes(state)) throw Error('QZONE_REPLY_STATE_INVALID');
    if (!this.db) return;
    this.db.prepare(`INSERT INTO qzone_comment_replies(comment_id,tid,author_uin,reason,text,state,receipt,error,attempts,reply_num_before,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,1,?,?,?)
      ON CONFLICT(comment_id) DO UPDATE SET text=excluded.text,reason=excluded.reason,state=excluded.state,
        receipt=excluded.receipt,error=excluded.error,attempts=qzone_comment_replies.attempts+1,
        -- 只在真的拿到了基线时才覆盖，避免后续非发送写入把基线抹掉。
        reply_num_before=CASE WHEN excluded.reply_num_before>=0 THEN excluded.reply_num_before
                              ELSE qzone_comment_replies.reply_num_before END,
        updated_at=excluded.updated_at`)
      .run(comment.id, comment.tid, comment.authorUin, reason, text, state, receipt, error,
        Number.isFinite(replyNumBefore) ? Number(replyNumBefore) : -1, at, at);
  }

  #historyFor(tid, limit) {
    if (!this.db) return [];
    return this.db.prepare(`SELECT author_uin,text,state FROM qzone_comment_replies
      WHERE tid=? AND text<>'' ORDER BY updated_at DESC LIMIT ?`).all(String(tid), Math.max(1, limit))
      .map((row) => ({ authorUin: row.author_uin, text: row.text, state: row.state }));
  }


  async reconcile({ num = 5, replynum = 50 } = {}) {
    if (!this.db) return { ok: true, checked: 0, confirmed: 0, reopened: 0, needsReview: 0 };
    const rows = this.db.prepare("SELECT * FROM qzone_comment_replies WHERE state='uncertain'").all();
    if (!rows.length) return { ok: true, checked: 0, confirmed: 0, reopened: 0, needsReview: 0 };
    let posts = [];
    try { posts = await this.fetchPostsWithComments({ num, replynum }); }
    catch (error) { return { ok: false, error: String(error?.message || error).slice(0, 160), checked: 0, confirmed: 0, reopened: 0, needsReview: 0 }; }
    const at = this.now();
    let confirmed = 0, reopened = 0, needsReview = 0;
    for (const row of rows) {
      const post = posts.find((item) => item.tid === row.tid);
      if (!post) continue;
      const targeted = this.db
        .prepare('SELECT floor, reply_num FROM qzone_comments WHERE id=?').get(String(row.comment_id));
      const floor = Number(targeted?.floor) || 0;
      if (!floor) {

        const hit = post.comments.find((c) => c.authorUin === this.myUin && c.content === row.text);
        if (hit) {
          this.db.prepare("UPDATE qzone_comment_replies SET state='sent',receipt=?,error='',updated_at=? WHERE comment_id=?")
            .run(hit.id, at, row.comment_id);
          confirmed++;
        } else {

          this.db.prepare("UPDATE qzone_comment_replies SET state='pending',error='not-found-on-recheck',updated_at=? WHERE comment_id=?")
            .run(at, row.comment_id);
          reopened++;
        }
        continue;
      }


      const current = post.comments.find((c) => c.floor === floor);
      const before = Number(row.reply_num_before);
      if (current && before >= 0 && Number(current.replyNum) > before) {
        this.db.prepare("UPDATE qzone_comment_replies SET state='sent',receipt=?,error='',updated_at=? WHERE comment_id=?")
          .run(`fct:${row.tid}:${floor}:${current.replyNum}`, at, row.comment_id);
        confirmed++;
      } else if (current && before >= 0 && Number(current.replyNum) <= before) {


        this.db.prepare("UPDATE qzone_comment_replies SET state='pending',error='reply-count-unchanged',updated_at=? WHERE comment_id=?")
          .run(at, row.comment_id);
        reopened++;
      } else {

        this.db.prepare("UPDATE qzone_comment_replies SET error='needs-review:no-baseline',updated_at=? WHERE comment_id=?")
          .run(at, row.comment_id);
        needsReview++;
      }
    }
    return { ok: true, checked: rows.length, confirmed, reopened, needsReview };
  }


  replies({ state = '', limit = 20 } = {}) {
    if (!this.db) return [];
    const args = [];
    let where = '';
    if (state) { where = 'WHERE state=?'; args.push(state); }
    return this.db.prepare(`SELECT * FROM qzone_comment_replies ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...args, Math.max(1, Math.min(100, limit)));
  }

  comments({ tid = '', limit = 20 } = {}) {
    if (!this.db) return [];
    const args = []; let where = '';
    if (tid) { where = 'WHERE tid=?'; args.push(tid); }
    return this.db.prepare(`SELECT * FROM qzone_comments ${where} ORDER BY posted_at DESC LIMIT ?`)
      .all(...args, Math.max(1, Math.min(200, limit)));
  }


  status() {
    const count = (state) => this.db
      ? Number(this.db.prepare('SELECT COUNT(*) n FROM qzone_comment_replies WHERE state=?').get(state)?.n) || 0
      : 0;
    return {
      autoReply: this.autoReply,
      writeParamsVerified: this.paramsVerified === true,
      comments: this.db ? Number(this.db.prepare('SELECT COUNT(*) n FROM qzone_comments').get()?.n) || 0 : 0,
      pending: count('pending'), sent: count('sent'), skipped: count('skipped'),
      uncertain: count('uncertain'), failed: count('failed'),

      needsReview: this.db
        ? Number(this.db.prepare("SELECT COUNT(*) n FROM qzone_comment_replies WHERE error LIKE 'needs-review%'").get()?.n) || 0
        : 0,
      lastSyncAt: this.lastSyncAt, lastError: this.lastError || null,
    };
  }
}

export default QzoneComments;
