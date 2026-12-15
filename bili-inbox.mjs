import { createHash } from 'node:crypto';


const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const API = 'https://api.bilibili.com';
const VC = 'https://api.vc.bilibili.com';

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
const id = (...parts) => createHash('sha256').update(parts.map(x => String(x ?? '')).join('|')).digest('hex').slice(0, 28);


const WAKE_MAX = 3;

export class BiliInbox {
  constructor({ db, actions = null, cookie = () => '', fetch: request = globalThis.fetch, budget = null,
    now = Date.now, myMid = '' } = {}) {
    if (!db) throw Error('BILI_INBOX_DB_REQUIRED');
    this.db = db;
    this.actions = actions;
    this.cookie = typeof cookie === 'function' ? cookie : () => String(cookie || '');
    this.fetch = request;
    this.budget = budget;
    this.now = now;
    this.myMid = String(myMid || '');
    this.lastError = '';
    this.ensure();
  }

  ensure() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bili_notifications(
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        item_id TEXT NOT NULL DEFAULT '',
        business_id INTEGER NOT NULL DEFAULT 1,
        subject_id TEXT NOT NULL DEFAULT '',
        root_id TEXT NOT NULL DEFAULT '',
        source_id TEXT NOT NULL DEFAULT '',
        target_id TEXT NOT NULL DEFAULT '',
        user_mid TEXT NOT NULL DEFAULT '',
        user_name TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        image TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        reply_time INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'new',
        note TEXT NOT NULL DEFAULT '',
        first_seen_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bili_notifications_status ON bili_notifications(status, reply_time DESC);
      CREATE INDEX IF NOT EXISTS bili_notifications_subject ON bili_notifications(subject_id, root_id);
      CREATE TABLE IF NOT EXISTS bili_dm_sessions(
        talker_id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        avatar TEXT NOT NULL DEFAULT '',
        session_type INTEGER NOT NULL DEFAULT 1,
        unread INTEGER NOT NULL DEFAULT 0,
        last_seqno INTEGER NOT NULL DEFAULT 0,
        last_ts INTEGER NOT NULL DEFAULT 0,
        ack_seqno INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'new',
        note TEXT NOT NULL DEFAULT '',
        -- 她已经处理到哪一条活动了。
        --
        -- 为什么不能只靠 unread / status 判断"还要不要叫她"：
        --   - unread 是**远端镜像**，我们回了以后远端不一定立刻归零；
        --     而它一旦保持 >0，只看 unread 就会每轮都把她叫醒一次（死循环）。
        --   - status='replied' 也拦不住：new 之外的任何状态在过去都照叫，
        --     因为过滤条件只排掉了 ignored。
        -- 所以这里存一个**水位线**：处理过的活动时间。只有"对方又说了新的"
        -- （last_ts 涨过它）才值得再叫她一次。详见 markDmSession 里的取舍。
        handled_ts INTEGER NOT NULL DEFAULT 0,
        -- 为这条**新消息**已经叫过她几次了。
        --
        -- 为什么需要上限：唤醒一次 = 跑一次完整推理（不是一次便宜的轮询）。
        -- 万一她醒来了却没处理（没回、也没标 ignored/deferred），光靠水位线
        -- 就会"每 20 分钟叫她一次、永远停不下来"。有上限就变成
        -- "最多试 N 次，剩下的留给面板" —— 既不因为一次被挡就永久丢失，
        -- 也不会把模型额度耗在一个她不想管的消息上。
        wake_attempts INTEGER NOT NULL DEFAULT 0,
        -- wake_attempts 是**对着哪一条活动**数的。
        --
        -- 为什么不能拿 handled_ts 当这个基准：它只在她处理时才推进，
        -- 所以"还没处理"期间 last_ts > handled_ts 一直成立 —— 用它当
        -- "来了新消息"的判据，每轮 sync 都会把计数清零，上限永远达不到。
        -- 这个字段记的是"上一次见到的 last_ts"，只有它**变了**才是真来了新的。
        wake_ts INTEGER NOT NULL DEFAULT 0,
        first_seen_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bili_dm_messages(
        msg_key TEXT PRIMARY KEY,
        talker_id TEXT NOT NULL,
        sender_uid TEXT NOT NULL DEFAULT '',
        msg_type INTEGER NOT NULL DEFAULT 1,
        content TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        seqno INTEGER NOT NULL DEFAULT 0,
        timestamp INTEGER NOT NULL DEFAULT 0,
        direction TEXT NOT NULL DEFAULT 'in',
        status TEXT NOT NULL DEFAULT 'new',
        first_seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bili_dm_messages_talker ON bili_dm_messages(talker_id, seqno DESC);
      -- 结果未知时"打算发的那条"。
      -- 为什么需要单独一张表：额度表故意不存原文（只存指纹），
      -- 但核实"平台到底收到没有"必须拿原文去比对远端。没有它，
      -- 待核项会永远核不掉 —— 而它又一直占着额度，等于两头受损。
      -- 放这里而不是额度表：额度表是配额账本，不该混入消息正文；
      -- 而消息正文本来就归收件箱管。核实完就删，不长期留存。
      CREATE TABLE IF NOT EXISTS bili_pending_sends(
        budget_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT '',
        target TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
    `);


    try {
      const cols = this.db.prepare('PRAGMA table_info(bili_dm_sessions)').all().map(r => String(r.name));
      if (!cols.includes('handled_ts')) {
        this.db.exec('ALTER TABLE bili_dm_sessions ADD COLUMN handled_ts INTEGER NOT NULL DEFAULT 0');
        this.db.exec('UPDATE bili_dm_sessions SET handled_ts=last_ts WHERE unread<=0');
      }
      if (!cols.includes('wake_attempts')) {
        this.db.exec('ALTER TABLE bili_dm_sessions ADD COLUMN wake_attempts INTEGER NOT NULL DEFAULT 0');
      }
      if (!cols.includes('wake_ts')) {
        this.db.exec('ALTER TABLE bili_dm_sessions ADD COLUMN wake_ts INTEGER NOT NULL DEFAULT 0');
      }
    } catch {                                  }
    return this;
  }

  #headers(referer = 'https://message.bilibili.com/') {
    return { Cookie: this.cookie(), 'User-Agent': UA, Referer: referer, Accept: 'application/json' };
  }

  async #get(url, referer) {
    const response = await this.fetch(url, { headers: this.#headers(referer), signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw Error('BILI_HTTP_' + response.status);
    const value = await response.json().catch(() => ({}));
    if (Number(value?.code) !== 0) {
      throw Error('BILI_' + String(value?.code ?? 'UNKNOWN') + ': ' + String(value?.message || value?.msg || 'B站没有说明原因'));
    }
    return value?.data ?? {};
  }


  async fetchNotifications({ kinds = ['reply', 'at'], perKind = 2 } = {}) {
    const added = [];
    const total = [];
    for (const kind of kinds) {
      let cursorId = 0, cursorTime = 0;
      for (let page = 0; page < Math.max(1, perKind); page++) {
        const query = new URLSearchParams({ platform: 'web', build: '0', mobi_app: 'web' });
        if (cursorId) { query.set('id', String(cursorId)); query.set('reply_time', String(cursorTime)); }
        const data = await this.#get(`${API}/x/msgfeed/${kind}?${query}`);
        const items = Array.isArray(data?.items) ? data.items : [];
        for (const raw of items) {
          const row = this.#normalizeNotification(kind, raw);
          if (!row) continue;
          total.push(row);
          if (this.#upsertNotification(row)) added.push(row);
        }
        const cursor = data?.cursor || {};
        if (cursor.is_end || !items.length) break;
        cursorId = Number(cursor.id) || 0;
        cursorTime = Number(cursor.time) || 0;
        if (!cursorId) break;
      }
    }
    this.lastError = '';
    return { added: added.length, items: total };
  }

  #normalizeNotification(kind, raw) {
    const item = raw?.item || {};
    const user = raw?.user || {};
    const subject = String(item.subject_id ?? item.oid ?? '');
    if (!subject && !item.target_id) return null;
    return {
      id: id(kind, raw?.id ?? item.target_id ?? subject, item.source_id ?? ''),
      kind,
      item_id: String(raw?.id ?? ''),
      business_id: Number(item.business_id) || 1,
      subject_id: subject,
      root_id: String(item.root_id ?? '0'),
      source_id: String(item.source_id ?? '0'),
      target_id: String(item.target_id ?? item.source_id ?? '0'),
      user_mid: String(user.mid ?? ''),
      user_name: clean(user.nickname || raw?.nickname || ''),
      content: clean(item.source_content || item.description || ''),
      title: clean(item.title || ''),
      image: String(item.image || ''),
      description: clean(item.description || ''),
      reply_time: Number(raw?.reply_time) || Math.floor(this.now() / 1000),
      at: this.now()
    };
  }

  #upsertNotification(row) {
    const existing = this.db.prepare('SELECT id FROM bili_notifications WHERE id=?').get(row.id);
    this.db.prepare(`INSERT INTO bili_notifications(id,kind,item_id,business_id,subject_id,root_id,source_id,target_id,
        user_mid,user_name,content,title,image,description,reply_time,status,first_seen_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'new',?,?)
      ON CONFLICT(id) DO UPDATE SET content=excluded.content, user_name=excluded.user_name,
        reply_time=excluded.reply_time, updated_at=excluded.updated_at`)
      .run(row.id, row.kind, row.item_id, row.business_id, row.subject_id, row.root_id, row.source_id, row.target_id,
        row.user_mid, row.user_name, row.content, row.title, row.image, row.description, row.reply_time, row.at, row.at);
    return !existing;
  }


  async fetchDmSessions() {
    const data = await this.#get(`${VC}/session_svr/v1/session_svr/get_sessions?session_type=4&group_fold=1&sort_rule=2&build=0&mobi_app=web&has_fold=1`,
      'https://message.bilibili.com/');
    const list = Array.isArray(data?.session_list) ? data.session_list : [];
    const added = [];
    for (const raw of list) {
      const talker = String(raw?.talker_id ?? '');
      if (!talker) continue;
      const name = clean(raw?.account_info?.name || raw?.group_name || '');
      const last = raw?.last_msg || {};
      const row = {
        talker_id: talker,
        name,
        avatar: String(raw?.account_info?.face || raw?.group_cover || ''),
        session_type: Number(raw?.session_type) || 1,
        unread: Number(raw?.unread_count) || 0,
        last_seqno: Number(raw?.session_ts || last?.msg_seqno) || 0,
        last_ts: Number(raw?.session_ts) || 0,
        ack_seqno: Number(raw?.ack_seqno) || 0,
        at: this.now()
      };
      const existed = this.db.prepare('SELECT talker_id FROM bili_dm_sessions WHERE talker_id=?').get(talker);


      this.db.prepare(`INSERT INTO bili_dm_sessions(talker_id,name,avatar,session_type,unread,last_seqno,last_ts,ack_seqno,status,first_seen_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'new',?,?)
        ON CONFLICT(talker_id) DO UPDATE SET name=excluded.name, avatar=excluded.avatar, unread=excluded.unread,
          last_seqno=excluded.last_seqno, last_ts=excluded.last_ts, ack_seqno=excluded.ack_seqno, updated_at=excluded.updated_at,
          -- 对方说了新的话（last_ts 变了）→ 计数归零：
          -- 新消息值得重新试那几次，不能因为上一条试满过就把这条也放弃。
          -- 判据用 wake_ts（上次见到的 last_ts），不能用 handled_ts
          -- —— 后者在她没处理时一直小于 last_ts，每轮都会误判成"来了新的"。
          wake_attempts=CASE WHEN excluded.last_ts<>bili_dm_sessions.wake_ts
            THEN 0 ELSE bili_dm_sessions.wake_attempts END,
          wake_ts=excluded.last_ts`)
        .run(row.talker_id, row.name, row.avatar, row.session_type, row.unread, row.last_seqno, row.last_ts, row.ack_seqno, row.at, row.at);
      if (!existed) added.push(row);
    }
    this.lastError = '';
    return { added: added.length, sessions: list.length };
  }


  async fetchDmMessages(talkerId, { size = 30, beginSeqno = 0 } = {}) {
    const talker = String(talkerId || '').trim();
    if (!/^\d{1,20}$/.test(talker)) throw Error('BILI_TALKER_INVALID');
    const query = new URLSearchParams({ talker_id: talker, session_type: '1', size: String(Math.max(1, Math.min(50, size))),
      begin_seqno: String(Math.max(0, Number(beginSeqno) || 0)), sender_device_id: '1', build: '0', mobi_app: 'web' });
    const data = await this.#get(`${VC}/svr_sync/v1/svr_sync/fetch_session_msgs?${query}`, 'https://message.bilibili.com/');
    const messages = Array.isArray(data?.messages) ? data.messages : [];
    const added = [];
    for (const raw of messages) {
      const row = this.#normalizeMessage(talker, raw);
      if (!row) continue;
      const existed = this.db.prepare('SELECT msg_key FROM bili_dm_messages WHERE msg_key=?').get(row.msg_key);
      this.db.prepare(`INSERT INTO bili_dm_messages(msg_key,talker_id,sender_uid,msg_type,content,text,seqno,timestamp,direction,status,first_seen_at)
        VALUES(?,?,?,?,?,?,?,?,?,'new',?)
        ON CONFLICT(msg_key) DO NOTHING`)
        .run(row.msg_key, row.talker_id, row.sender_uid, row.msg_type, row.content, row.text, row.seqno, row.timestamp, row.direction, row.at);
      if (!existed) added.push(row);
    }
    this.lastError = '';
    return { added: added.length, items: messages.map(m => this.#normalizeMessage(talker, m)).filter(Boolean),
      hasMore: Number(data?.has_more) === 1, minSeqno: Number(data?.min_seqno) || 0, maxSeqno: Number(data?.max_seqno) || 0 };
  }

  #normalizeMessage(talker, raw) {
    if (!raw) return null;
    const key = String(raw.msg_key ?? raw.msg_seqno ?? '');
    if (!key) return null;
    const rawContent = String(raw.content || '');
    let text = '';
    try {
      const parsed = JSON.parse(rawContent);
      text = clean(parsed?.content ?? parsed?.text ?? parsed?.title ?? '');
      if (!text && parsed?.title) text = clean(parsed.title + ' ' + (parsed.text || ''));
    } catch { text = clean(rawContent); }
    return {
      msg_key: key,
      talker_id: String(talker),
      sender_uid: String(raw.sender_uid ?? ''),
      msg_type: Number(raw.msg_type) || 1,
      content: rawContent.slice(0, 2000),
      text,
      seqno: Number(raw.msg_seqno) || 0,
      timestamp: Number(raw.timestamp) || 0,
      direction: String(raw.sender_uid ?? '') === String(this.myMid) ? 'out' : 'in',
      at: this.now()
    };
  }


  async thread({ oid, root, size = 20 } = {}) {
    const target = String(root || '0');
    const object = String(oid || '');
    if (!object || !/^\d+$/.test(object)) throw Error('BILI_OID_INVALID');
    if (!/^\d+$/.test(target) || target === '0') throw Error('BILI_ROOT_REQUIRED');
    const query = new URLSearchParams({ type: '1', oid: object, root: target, ps: String(Math.max(1, Math.min(49, size))), pn: '1' });
    const data = await this.#get(`${API}/x/v2/reply/reply?${query}`, 'https://www.bilibili.com/');
    const replies = Array.isArray(data?.replies) ? data.replies : [];
    return {
      oid: object, root: target,
      total: Number(data?.page?.count) || replies.length,
      items: replies.map(r => ({
        rpid: String(r?.rpid_str || r?.rpid || ''),
        root: String(r?.root_str || r?.root || '0'),
        parent: String(r?.parent_str || r?.parent || '0'),
        mid: String(r?.mid ?? ''),
        name: clean(r?.member?.uname || ''),
        text: clean(r?.content?.message || ''),
        like: Number(r?.like) || 0,
        at: Number(r?.ctime) || 0
      }))
    };
  }


  async replyComment({ oid, root = '0', parent = '0', text = '', reason = '', source = 'autonomous', chat = '' } = {}) {
    const object = String(oid || '').trim();
    let rootId = String(root || '0');
    const parentId = String(parent || '0');
    if (!object || !/^\d+$/.test(object)) throw Error('BILI_OID_INVALID');
    if (!this.actions?.comment) throw Error('BILI_COMMENT_UNAVAILABLE');


    const inbounds = this.#notificationsFor(object);
    const matched = inbounds.filter(row => this.#floorMatches(row, rootId, parentId));
    if (inbounds.length && !matched.length) {
      throw Error('BILI_FLOOR_MISMATCH: 这个楼层和入站通知里的对不上（通知里的 root/source 才是我能回复的位置），先用 bili_inbox thread 看清现场。');
    }

    if (rootId === '0' && matched.some(row => String(row.root_id || '0') === '0') && parentId !== '0') {
      rootId = parentId;
    }


    const answered = matched.find(row => String(row.status || '') === 'replied');
    if (answered) {
      return { state: 'duplicate', code: 'BILI_NOTIFICATION_ALREADY_REPLIED', oid: object, root: rootId,
        parent: parentId, notificationId: String(answered.id),
        notice: '这条通知已经回过了，没有再发第二条 —— 同一个楼层回两次就是刷屏。' };
    }
    const target = `${object}/${rootId === '0' ? 'top' : rootId}/${parentId}`;
    const reservation = this.budget ? this.budget.reserve({ kind: 'comment_reply', target, text, source, root, parent, fromInbox: true }) : { ok: true, reservation: { id: '' } };
    if (!reservation.ok) return { state: 'blocked', ...reservation };

    this.#rememberPending(reservation.reservation.id, { kind: 'comment_reply', target, text });
    try {
      const posted = await this.actions.comment(object, text, { root: rootId, parent: parentId });


      const receipt = String(posted?.rpid || '').trim();
      if (!receipt) {
        this.budget?.markUnknown(reservation.reservation.id, 'BILI_EMPTY_RECEIPT');
        this.#recordAction({ kind: 'comment_reply', oid: object, root: rootId, parent: parentId, text, reason, source,
          state: 'unknown', receipt: 'no-rpid' });
        return { state: 'unknown', error: 'BILI_EMPTY_RECEIPT', oid: object, root: rootId, parent: parentId,
          notice: 'B站没有回执（body 里没有 rpid），这条可能已经发出去了。先核实，别立刻重发。' };
      }
      this.budget?.markSent(reservation.reservation.id, receipt);
      this.#forgetPending(reservation.reservation.id);

      this.#markNotificationsReplied(matched, reason);
      this.#recordAction({ kind: 'comment_reply', oid: object, root: rootId, parent: parentId, text, reason, source,
        state: 'posted', receipt });
      return { state: 'posted', rpid: receipt, oid: object, root: rootId, parent: parentId,
        notice: '这条回复真的发到评论区了。' };
    } catch (error) {
      const message = String(error?.message || error);
      if (/BILI_HTTP_5\d\d|timeout|TIMEOUT|network/i.test(message)) {
        this.budget?.markUnknown(reservation.reservation.id, message);
        return { state: 'unknown', error: message, notice: 'B站没有回执，这条可能已经发出去了。先核实，别立刻重发。' };
      }
      this.budget?.markFailed(reservation.reservation.id, message);
      this.#forgetPending(reservation.reservation.id);
      this.#recordAction({ kind: 'comment_reply', oid: object, root: rootId, parent: parentId, text, reason, source,
        state: 'failed', receipt: message });
      throw error;
    }
  }


  async replyDm({ talkerId, text = '', reason = '', source = 'autonomous', allowStart = false } = {}) {
    const talker = String(talkerId || '').trim();
    if (!/^\d{1,20}$/.test(talker)) throw Error('BILI_TALKER_INVALID');
    const inbound = this.db.prepare("SELECT COUNT(*) n FROM bili_dm_messages WHERE talker_id=? AND direction='in'").get(talker);
    if (!Number(inbound?.n) && !allowStart) throw Error('BILI_DM_NO_INBOUND: 对方没有先发过私信，不主动私信陌生人。');
    if (!this.actions?.dm) throw Error('BILI_DM_UNAVAILABLE');
    const reservation = this.budget ? this.budget.reserve({ kind: 'dm', target: talker, text, source, fromInbox: true }) : { ok: true, reservation: { id: '' } };
    if (!reservation.ok) return { state: 'blocked', ...reservation };
    this.#rememberPending(reservation.reservation.id, { kind: 'dm', target: talker, text });
    try {
      const sent = await this.actions.dm(talker, text);


      const dmReceipt = String(sent?.msg_key || '').trim();
      if (!dmReceipt) {
        this.budget?.markUnknown(reservation.reservation.id, 'BILI_EMPTY_RECEIPT');
        return { state: 'unknown', error: 'BILI_EMPTY_RECEIPT', talker_id: talker,
          notice: 'B站没有回执（body 里没有 msg_key），这条私信可能已经发出去了。先核实，别立刻重发。' };
      }
      this.budget?.markSent(reservation.reservation.id, dmReceipt);
      this.#forgetPending(reservation.reservation.id);
      const key = 'self_' + id(talker, text, this.now());
      this.db.prepare(`INSERT INTO bili_dm_messages(msg_key,talker_id,sender_uid,msg_type,content,text,seqno,timestamp,direction,status,first_seen_at)
        VALUES(?,?,?,?,?,?,?,?,?,'sent',?) ON CONFLICT(msg_key) DO NOTHING`)
        .run(key, talker, this.myMid, 1, JSON.stringify({ content: text }), clean(text),
          Number(sent?.msg_seqno) || 0, Math.floor(this.now() / 1000), 'out', this.now());
      this.db.prepare("UPDATE bili_dm_sessions SET status='replied', note=?, updated_at=? WHERE talker_id=?")
        .run(clean(reason).slice(0, 120), this.now(), talker);

      this.#advanceDm(talker);
      return { state: 'sent', msg_key: dmReceipt, talker_id: talker, notice: '私信已经真的发出去了。' };
    } catch (error) {
      const message = String(error?.message || error);
      if (/BILI_HTTP_5\d\d|timeout|TIMEOUT|network/i.test(message)) {
        this.budget?.markUnknown(reservation.reservation.id, message);
        return { state: 'unknown', error: message, notice: 'B站没有回执，这条私信可能已经发出去了。先核实，别立刻重发。' };
      }
      this.budget?.markFailed(reservation.reservation.id, message);
      this.#forgetPending(reservation.reservation.id);
      throw error;
    }
  }


  #rememberPending(budgetId, { kind = '', target = '', text = '' } = {}) {
    if (!budgetId) return;
    try {
      this.db.prepare(`INSERT INTO bili_pending_sends(budget_id,kind,target,text,created_at)
        VALUES(?,?,?,?,?) ON CONFLICT(budget_id) DO UPDATE SET text=excluded.text, created_at=excluded.created_at`)
        .run(String(budgetId), String(kind), String(target), String(text).slice(0, 2000), this.now());
    } catch {                          }
  }


  #forgetPending(budgetId) {
    if (!budgetId) return;
    try { this.db.prepare('DELETE FROM bili_pending_sends WHERE budget_id=?').run(String(budgetId)); }
    catch {                 }
  }


  #advanceDm(talkerId) {
    const talker = String(talkerId || '').trim();
    if (!talker) return;
    try {


      this.db.prepare('UPDATE bili_dm_sessions SET handled_ts=MAX(handled_ts,last_ts,1) WHERE talker_id=?')
        .run(talker);
    } catch {                            }
  }


  claimDmWake(talkerId) {
    const talker = String(talkerId || '').trim();
    if (!talker) return { attempts: 0 };
    try {
      const row = this.db.prepare('SELECT last_ts,wake_ts,wake_attempts FROM bili_dm_sessions WHERE talker_id=?').get(talker);
      if (!row) return { attempts: 0 };
      const same = Number(row.wake_ts || 0) === Number(row.last_ts || 0);
      const next = same ? Number(row.wake_attempts || 0) + 1 : 1;
      this.db.prepare('UPDATE bili_dm_sessions SET wake_ts=last_ts, wake_attempts=?, updated_at=? WHERE talker_id=?')
        .run(next, this.now(), talker);
      return { attempts: next, limit: WAKE_MAX };
    } catch { return { attempts: 0 }; }
  }


  #notificationsFor(oid) {
    try {
      return this.db.prepare('SELECT id,status,root_id,source_id,target_id FROM bili_notifications WHERE subject_id=?')
        .all(String(oid || ''));
    } catch { return []; }
  }


  #floorMatches(row, rootId, parentId) {
    const root = String(row?.root_id || '0');
    if (root !== '0' && root !== String(rootId)) return false;
    const source = String(row?.source_id || '0');
    const target = String(row?.target_id || '0');
    const parents = /^\d+$/.test(source) && source !== '0' ? [source]
      : [target].filter(value => /^\d+$/.test(value) && value !== '0');
    if (!parents.length) return true;
    return parents.includes(String(parentId));
  }


  #markNotificationsReplied(rows, reason) {
    for (const row of rows || []) {
      try {
        this.db.prepare("UPDATE bili_notifications SET status='replied', note=?, updated_at=? WHERE id=?")
          .run(clean(reason).slice(0, 200), this.now(), String(row.id));
      } catch {                                           }
    }
  }

  #recordAction({ kind, oid = '', root = '', parent = '', text = '', reason = '', source = '', state, receipt = '' }) {

    try {
      this.db.prepare(`INSERT INTO bili_activity(at,kind,bvid,title,ok,detail,source,chat,result_count)
        VALUES(?,?,?,?,?,?,?,?,1)`)
        .run(this.now(), kind, oid ? 'aid' + oid : '', clean(reason).slice(0, 160), state === 'posted' || state === 'sent' ? 1 : 0,
          [clean(text).slice(0, 120), root && root !== '0' ? 'root=' + root : '', receipt ? 'rpid=' + receipt : ''].filter(Boolean).join(' '),
          source, '');
    } catch {                        }
    try {
      this.db.prepare(`INSERT INTO video_actions(at,bvid,kind,state,reason,source,detail)
        VALUES(?,?,?,?,?,?,?)`)
        .run(this.now(), oid ? 'aid' + oid : '', kind,
          state === 'posted' || state === 'sent' ? 'ok' : (state === 'unknown' ? 'unknown' : 'failed'),
          clean(reason).slice(0, 160), source, clean(text).slice(0, 120));
    } catch { }
  }


  notifications({ status = '', kind = '', limit = 30 } = {}) {
    const where = [], args = [];
    if (status) { where.push('status=?'); args.push(status); }
    if (kind) { where.push('kind=?'); args.push(kind); }
    const rows = this.db.prepare(`SELECT * FROM bili_notifications ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY reply_time DESC LIMIT ?`).all(...args, Math.max(1, Math.min(100, Number(limit) || 30)));
    return rows.map(row => ({
      id: row.id, kind: row.kind, status: row.status, note: row.note,
      businessId: Number(row.business_id), subjectId: row.subject_id, rootId: row.root_id,
      sourceId: row.source_id, targetId: row.target_id,
      user: { mid: row.user_mid, name: row.user_name },
      content: row.content, title: row.title, description: row.description,
      replyTime: Number(row.reply_time), firstSeenAt: Number(row.first_seen_at)
    }));
  }

  dmSessions({ limit = 20 } = {}) {
    return this.db.prepare('SELECT * FROM bili_dm_sessions ORDER BY updated_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(50, Number(limit) || 20)))
      .map(row => ({
        talkerId: row.talker_id, name: row.name, avatar: row.avatar,
        unread: Number(row.unread), lastSeqno: Number(row.last_seqno), lastTs: Number(row.last_ts),
        handledTs: Number(row.handled_ts),
        ackSeqno: Number(row.ack_seqno), status: row.status, note: row.note,
        firstSeenAt: Number(row.first_seen_at), updatedAt: Number(row.updated_at)
      }));
  }

  dmHistory(talkerId, { limit = 30 } = {}) {
    const talker = String(talkerId || '').trim();
    return this.db.prepare('SELECT * FROM bili_dm_messages WHERE talker_id=? ORDER BY seqno DESC, timestamp DESC LIMIT ?')
      .all(talker, Math.max(1, Math.min(100, Number(limit) || 30)))
      .map(row => ({
        msgKey: row.msg_key, talkerId: row.talker_id, senderUid: row.sender_uid,
        msgType: Number(row.msg_type), text: row.text, seqno: Number(row.seqno),
        timestamp: Number(row.timestamp), direction: row.direction, status: row.status
      }));
  }

  markNotification(id, status = 'considered', note = '') {
    const allowed = new Set(['new', 'considered', 'replied', 'ignored', 'deferred', 'expired']);
    if (!allowed.has(status)) throw Error('BILI_NOTIFICATION_STATUS_INVALID');
    this.db.prepare('UPDATE bili_notifications SET status=?, note=?, updated_at=? WHERE id=?')
      .run(status, clean(note).slice(0, 200), this.now(), String(id));
    return { id, status };
  }

  markDmSession(talkerId, status = 'considered', note = '') {
    const allowed = new Set(['new', 'considered', 'replied', 'ignored', 'deferred']);
    if (!allowed.has(status)) throw Error('BILI_DM_STATUS_INVALID');
    this.db.prepare('UPDATE bili_dm_sessions SET status=?, note=?, updated_at=? WHERE talker_id=?')
      .run(status, clean(note).slice(0, 200), this.now(), String(talkerId));


    if (status !== 'new') this.#advanceDm(talkerId);
    return { talkerId, status };
  }

  summary() {
    const one = (sql, ...args) => Number(this.db.prepare(sql).get(...args)?.n) || 0;
    return {
      notifications: one('SELECT COUNT(*) n FROM bili_notifications'),
      notificationsNew: one("SELECT COUNT(*) n FROM bili_notifications WHERE status='new'"),
      notificationsReplied: one("SELECT COUNT(*) n FROM bili_notifications WHERE status='replied'"),
      notificationsIgnored: one("SELECT COUNT(*) n FROM bili_notifications WHERE status='ignored'"),
      dmSessions: one('SELECT COUNT(*) n FROM bili_dm_sessions'),
      dmUnread: one('SELECT COALESCE(SUM(unread),0) n FROM bili_dm_sessions'),
      dmMessages: one('SELECT COUNT(*) n FROM bili_dm_messages'),

      unknown: Number(this.budget?.status?.()?.unknown) || 0,
      lastError: this.lastError || null,
      budget: this.budget?.status?.() || null
    };
  }


  pendingUnknown({ limit = 20 } = {}) {
    if (!this.budget?.pendingUnknown) return [];
    return this.budget.pendingUnknown({ limit });
  }


  async verifyUnknown(budgetId, { expect = '', limit = 30 } = {}) {
    const id = String(budgetId || '').trim();
    if (!id) throw Error('BILI_BUDGET_ID_REQUIRED');
    if (!this.budget?.resolveUnknown) throw Error('BILI_BUDGET_UNAVAILABLE');
    const rows = this.budget.pendingUnknown({ limit: 50 });
    const row = rows.find(r => String(r.id) === id);
    if (!row) return { state: 'unclear', reason: 'not-found',
      notice: '没有这条待核记录（可能已经核过了）。' };


    const stored = this.db.prepare('SELECT text FROM bili_pending_sends WHERE budget_id=?').get(id);
    const want = clean(expect) || clean(stored?.text);
    if (!want) {


      return { state: 'unclear', reason: 'expect-required', kind: row.kind, target: row.target,
        notice: '要核实哪一条，需要把它本来的内容一起给我（expect）；'
          + '没有原文就没法确认远端那条是不是它，这次先保持待核。' };
    }

    let found = null;
    let probeError = '';
    try {
      if (row.kind === 'dm') found = await this.#foundInDm(row.target, want);
      else if (row.kind === 'comment_reply' || row.kind === 'comment') {
        found = await this.#foundInComment(row.target, want, { limit });
      } else {

        return { state: 'unclear', reason: 'kind-unsupported', kind: row.kind,
          notice: `这一类（${row.kind}）还没有核实办法，先保持待核。` };
      }
    } catch (error) {
      probeError = clean(error?.message || error).slice(0, 160);
    }

    if (probeError) {


      return { state: 'unclear', reason: 'probe-failed', kind: row.kind, target: row.target,
        error: probeError, notice: '这次没能查到远端，先保持待核，等下次再核。' };
    }
    if (found === null) {
      return { state: 'unclear', reason: 'no-evidence', kind: row.kind, target: row.target,
        notice: '远端查不到比对依据（可能页数不够或接口没给），先保持待核。' };
    }
    if (found) {
      this.budget.resolveUnknown(id, { confirmed: true, receipt: String(found.receipt || '') });
      if (row.kind === 'comment_reply') {
        const [oid, root, parent] = String(row.target || '').split('/');
        this.#markNotificationsReplied(this.#notificationsFor(oid)
          .filter(item => this.#floorMatches(item,root,parent)), '远端核实已回复');
      }
      this.#forgetPending(id);
      this.#recordProbe(id, row, 'sent', found.receipt);
      return { state: 'sent', kind: row.kind, target: row.target,
        receipt: String(found.receipt || ''),
        notice: '远端确实有一条内容一致的消息，记为已发出（额度照常计入）。' };
    }
    this.budget.resolveUnknown(id, { confirmed: false, error: '远端查证：没有发出去' });
    this.#forgetPending(id);
    this.#recordProbe(id, row, 'not-sent', '');
    return { state: 'not-sent', kind: row.kind, target: row.target,
      notice: '远端没有这条消息，确实没发出去；额度已经释放，可以重发了。' };
  }


  async #foundInDm(talkerId, want) {
    const data = await this.fetchDmMessages(talkerId, { size: 30 });
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) return null;
    const mine = items.filter(m => m.direction === 'out');
    const hit = mine.find(m => clean(m.text) === want) || mine.find(m => clean(m.text).includes(want));
    if (hit) return { receipt: String(hit.msg_key || '') };

    if (data?.hasMore) return null;
    return false;
  }


  async #foundInComment(target, want, { limit = 30 } = {}) {
    const [oid, rootId, parentId] = String(target || '').split('/');
    if (!/^\d+$/.test(String(oid || ''))) return null;

    const mineOf = (list, textOf, midOf, rpidOf) => {
      const mine = list.filter(r => String(midOf(r)) === String(this.myMid));
      if (!mine.length) return null;
      const hit = mine.find(r => clean(textOf(r)) === want);
      return hit ? { receipt: String(rpidOf(hit) || '') } : null;
    };


    if (!rootId || rootId === 'top') {
      const size = Math.max(1, Math.min(49, limit));
      const query = new URLSearchParams({ type: '1', oid: String(oid), ps: String(size), pn: '1' });
      const data = await this.#get(`${API}/x/v2/reply?${query}`, 'https://www.bilibili.com/');
      const replies = Array.isArray(data?.replies) ? data.replies : [];
      if (!replies.length) return null;
      const hit = mineOf(replies, r => r?.content?.message, r => r?.mid, r => r?.rpid_str || r?.rpid);
      if (hit) return hit;
      const total = Number(data?.page?.count) || 0;

      return total > 0 && total <= replies.length ? false : null;
    }


    const thread = await this.thread({ oid, root: rootId, size: limit });
    const items = Array.isArray(thread?.items) ? thread.items : [];
    if (!items.length) return null;
    const hit = mineOf(items, r => r.text, r => r.mid, r => r.rpid);
    if (hit) return hit;
    const total = Number(thread?.total) || 0;
    void parentId;
    return total > 0 && total <= items.length ? false : null;
  }


  #recordProbe(budgetId, row, verdict, receipt) {
    try {
      this.db.prepare(`INSERT INTO bili_activity(at,kind,bvid,title,ok,detail,source,chat,result_count)
        VALUES(?,?,?,?,?,?,?,?,1)`)
        .run(this.now(), 'verify_' + String(row.kind || ''), '', '核实结果未知', verdict === 'sent' ? 1 : 0,
          ['budget=' + budgetId, 'verdict=' + verdict, receipt ? 'receipt=' + receipt : ''].filter(Boolean).join(' '),
          'verify', '');
    } catch {                    }
  }


  async reconcile({ limit = 5 } = {}) {
    const pending = this.pendingUnknown({ limit });
    const out = { checked: 0, sent: 0, notSent: 0, unclear: 0, items: [] };
    for (const item of pending) {
      let verdict;
      try {
        verdict = await this.verifyUnknown(item.id, {});
      } catch (error) {
        verdict = { state: 'unclear', reason: 'verify-threw', error: clean(error?.message || error).slice(0, 120) };
      }
      out.checked++;
      if (verdict.state === 'sent') out.sent++;
      else if (verdict.state === 'not-sent') out.notSent++;
      else out.unclear++;
      out.items.push({ id: item.id, kind: item.kind, target: item.target, state: verdict.state,
        reason: verdict.reason || '', notice: verdict.notice || '' });
    }
    return { ...out, remaining: this.pendingUnknown({ limit: 50 }).length };
  }


  static isPlatformName(name) {
    const text = String(name || '').replace(/\s+/g, '');
    if (!text) return false;
    return /哔哩哔哩|bilibili|社区|系统通知|系统消息|官方|客服|小助手|小管家|创作中心|创作小助手|活动君|公告|温馨提醒|自动回复|机器人|bot/i
      .test(text);
  }


  needsAttention() {
    const isPlatform = BiliInbox.isPlatformName;
    const mine = String(this.myMid || '');
    const rows = this.db.prepare(`SELECT id,kind,user_name,content,user_mid FROM bili_notifications
      WHERE status='new' ORDER BY reply_time DESC LIMIT 10`).all();


    const real = rows.filter(row => row.kind !== 'system'
      && !isPlatform(row.user_name) && !(mine && String(row.user_mid || '') === mine));


    const dm = this.db.prepare(`SELECT talker_id,unread,name,last_ts,handled_ts,status,wake_attempts FROM bili_dm_sessions
      WHERE COALESCE(status,'')<>'ignored'`).all();


    const newestDirs = this.db.prepare(`SELECT
        MAX(CASE WHEN direction='in'  THEN timestamp END) inTs,
        MAX(CASE WHEN direction='out' THEN timestamp END) outTs,
        COUNT(*) c
      FROM bili_dm_messages WHERE talker_id=?`);
    const isFresh = row => {
      const handled = Number(row.handled_ts || 0);
      const advanced = Number(row.last_ts || 0) > handled || handled === 0;
      if (!advanced) return false;
      let info = { inTs: 0, outTs: 0, c: 0 };
      try { info = newestDirs.get(String(row.talker_id)) || info; } catch { info = { inTs: 0, outTs: 0, c: 0 }; }

      if (!Number(info.c || 0)) return Number(row.unread || 0) > 0;


      return Number(info.inTs || 0) >= Number(info.outTs || 0);
    };


    const dmReal = dm.filter(row => isFresh(row) && Number(row.wake_attempts || 0) < WAKE_MAX
      && !isPlatform(row.name) && !(mine && String(row.talker_id) === mine));


    const filtered = [...rows.filter(r => r.kind === 'system' || isPlatform(r.user_name)
      || (mine && String(r.user_mid || '') === mine)).map(r => r.user_name),
      ...dm.filter(r => !isFresh(r) || isPlatform(r.name) || (mine && String(r.talker_id) === mine)).map(r => r.name)];


    const pending = this.pendingUnknown({ limit: 10 });
    return {
      count: real.length + dmReal.length + pending.length,
      notifications: real.map(row => ({ id: row.id, kind: row.kind, from: row.user_name,
        preview: String(row.content || '').slice(0, 60) })),


      dms: dmReal.map(row => ({ talkerId: row.talker_id, name: row.name, unread: Number(row.unread) || 0,
        handledTs: Number(row.handled_ts) || 0, lastTs: Number(row.last_ts) || 0 })),
      pendingUnknown: pending.map(row => ({ budgetId: row.id, kind: row.kind,
        target: row.target, at: row.reservedAt })),

      filtered
    };
  }


  async sync({ notifications = true, dms = true } = {}) {
    const result = { notifications: null, sessions: null, error: '' };
    try {
      if (notifications) result.notifications = await this.fetchNotifications();
    } catch (error) { result.error = '通知：' + String(error?.message || error).slice(0, 80); }
    try {
      if (dms) {
        result.sessions = await this.fetchDmSessions();
        const failedContent = [];


        const fresh = this.dmSessions({ limit: 8 })
          .filter(s => Number(s.unread) > 0 || Number(s.lastTs || 0) > Number(s.handledTs || 0));
        for (const session of fresh) {
          try { await this.fetchDmMessages(session.talkerId, { size: 20 }); }
          catch (error) { failedContent.push(String(error?.message || error).slice(0, 60)); }
        }
        if (failedContent.length) result.error += (result.error ? '；' : '') +
          `私信内容：${failedContent.length} 个会话拉取失败（${failedContent.slice(0, 3).join('；')}）`;
      }
    } catch (error) { result.error = (result.error ? result.error + '；' : '') + '私信：' + String(error?.message || error).slice(0, 80); }
    if (result.error) this.lastError = result.error;
    return result;
  }
}

export default BiliInbox;
