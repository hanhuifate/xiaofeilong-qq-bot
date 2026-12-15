import {randomUUID} from 'node:crypto';

const parse = value => JSON.parse(value);
const compact = value => String(value || '').replace(/\s+/g, ' ').trim();

function chinaClock(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

export function scheduledDate(date, time = '22:00', timeZone = 'Asia/Shanghai') {
  const clock = chinaClock(date, timeZone);
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) throw Error('QZONE_DAILY_TIME_INVALID');
  const currentMinutes = Number(clock.hour) * 60 + Number(clock.minute);
  const scheduledMinutes = Number(match[1]) * 60 + Number(match[2]);
  return {
    date: `${clock.year}-${clock.month}-${clock.day}`,
    due: currentMinutes >= scheduledMinutes
  };
}

export function cleanDraft(value) {
  let text = String(value || '')
    .replace(/```(?:text|markdown)?/gi, '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/@\d{5,12}/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > 1200) text = text.slice(0, 1200).trimEnd();
  return text;
}

function safeDigestText(value) {
  return compact(value)
    .replace(/https?:\/\/\S+/gi, '[链接省略]')
    .replace(/@\d{5,12}/g, '@某人')
    .replace(/(?<!\d)\d{7,12}(?!\d)/g, '[号码省略]')
    .slice(0, 220);
}

export class QzoneDailyService {
  constructor(bot, {now = () => Date.now()} = {}) {
    this.bot = bot;
    this.now = now;
    this.timer = null;
    this.running = false;
    this.retryAt = 0;
    this.init();
    bot.qzoneDaily = this;
  }

  init() {
    const db = this.bot.memory.store?.db;
    if (!db) throw Error('DURABLE_STORAGE_REQUIRED');
    db.exec(`CREATE TABLE IF NOT EXISTS qzone_daily_drafts(
      date TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      content TEXT NOT NULL,
      visibility TEXT NOT NULL,
      status TEXT NOT NULL,
      preview_message_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      result TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS qzone_daily_status ON qzone_daily_drafts(status,created_at);`);
  }

  settings() {
    const source = {
      ...(this.bot.cfg.qzoneDaily || {}),
      ...(this.bot.memory.store?.setting('global', 'qzoneDaily') || {})
    };
    return {


      enabled: source.enabled === true,
      time: /^([01]\d|2[0-3]):[0-5]\d$/.test(source.time || '') ? source.time : '22:00',
      timeZone: source.timeZone || 'Asia/Shanghai',
      visibility: ['friends', 'public', 'self'].includes(source.visibility) ? source.visibility : 'friends',
      lookbackHours: Math.max(6, Math.min(72, Number(source.lookbackHours) || 24)),
      approvalHours: Math.max(2, Math.min(48, Number(source.approvalHours) || 24))
    };
  }

  saveSettings(input = {}) {
    const current = this.settings();
    const next = {
      ...current,
      enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
      time: input.time === undefined ? current.time : String(input.time),
      visibility: input.visibility === undefined ? current.visibility : String(input.visibility),
      lookbackHours: input.lookbackHours === undefined ? current.lookbackHours : Number(input.lookbackHours),
      approvalHours: input.approvalHours === undefined ? current.approvalHours : Number(input.approvalHours)
    };
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(next.time)) throw Error('QZONE_DAILY_TIME_INVALID');
    if (!['friends', 'public', 'self'].includes(next.visibility)) throw Error('QZONE_DAILY_VISIBILITY_INVALID');
    if (!Number.isInteger(next.lookbackHours) || next.lookbackHours < 6 || next.lookbackHours > 72) throw Error('QZONE_DAILY_LOOKBACK_INVALID');
    if (!Number.isInteger(next.approvalHours) || next.approvalHours < 2 || next.approvalHours > 48) throw Error('QZONE_DAILY_APPROVAL_INVALID');
    this.bot.memory.store.setting('global', 'qzoneDaily', next);
    this.bot.memory.store.audit('global', 'local-panel', 'qzone_daily_settings_changed', {
      enabled: next.enabled,
      time: next.time,
      visibility: next.visibility
    });
    this.retryAt = 0;
    this.bot.update({qzoneDaily: this.status(), qzoneDailySettings: next, lastQzoneDailyError: null});
    return next;
  }

  owner() {
    return String(this.bot.moderation?.settings?.().owners?.[0] || '');
  }

  row(date) {
    return this.bot.memory.store.db.prepare('SELECT * FROM qzone_daily_drafts WHERE date=?').get(date) || null;
  }

  pending(owner) {
    const since = this.now() - this.settings().approvalHours * 3600000;
    return this.bot.memory.store.db.prepare(`SELECT * FROM qzone_daily_drafts
      WHERE owner=? AND status IN ('ready_to_send','awaiting_approval') AND created_at>=?
      ORDER BY created_at DESC LIMIT 1`).get(owner, since) || null;
  }

  status() {
    const row = this.bot.memory.store.db.prepare('SELECT * FROM qzone_daily_drafts ORDER BY created_at DESC LIMIT 1').get();
    return row ? {
      date: row.date,
      status: row.status,
      visibility: row.visibility,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString()
    } : {status: 'idle'};
  }

  digest(cutoff) {
    const store = this.bot.memory.store;
    const owner = this.owner();
    const ownerChat = `private:${owner}`;
    const sourceNames = new Map();
    let sourceIndex = 0;
    const sourceName = chat => {
      if (!sourceNames.has(chat)) sourceNames.set(chat, `来源${String.fromCharCode(65 + sourceIndex++)}`);
      return sourceNames.get(chat);
    };
    const messages = store.events(undefined, 1600)
      .filter(item => item.at >= cutoff && item.role === 'user' && item.text)
      .filter(item => !String(item.chat).startsWith('private:') || item.chat === ownerChat)
      .slice(-180)
      .map(item => {
        const text = safeDigestText(item.text);
        return text ? `- ${sourceName(item.chat)}：${text}` : '';
      })
      .filter(Boolean);
    const memories = store.db.prepare(`SELECT text,importance,updated_at FROM learned_memories
      WHERE chat NOT LIKE 'private:%' AND (expires=0 OR expires>?) AND importance>=0.5
      ORDER BY importance DESC,updated_at DESC LIMIT 16`).all(this.now())
      .map(item => `- ${safeDigestText(item.text)}`).filter(item => !item.endsWith('：'));
    const featureRows = store.db.prepare(`SELECT DISTINCT action FROM bot_audit
      WHERE at>=? AND action NOT IN ('message_received','social_reply','social_silence','social_scheduled','persona_changed')
      ORDER BY at DESC LIMIT 80`).all(this.now() - 7 * 86400000).map(item => item.action);
    const capabilities = this.bot.cfg.capabilities || {};
    const features = [
      '自然群聊与私聊',
      this.bot.cfg.memory?.longTermEnabled ? '长期记忆' : '',
      capabilities.webSearchAllGroups || capabilities.webSearchAllChats ? '联网搜索' : '',
      capabilities.browserGroups?.length ? '按群授权的浏览器操作' : '',
      this.bot.doubao?.enabled ? 'ChatGPT 生图' : '',
      this.bot.cfg.voiceOutput?.enabled ? '语音' : '',
      this.bot.cfg.voiceOutput?.singing?.enabled ? '唱歌与翻唱' : '',
      'Qzone 说说审批发布',
      '跨对话记忆检索',
      this.bot.cfg.pokes?.enabled ? '戳一戳互动' : ''
    ].filter(Boolean);
    return [
      `扫描时间范围：最近 ${this.settings().lookbackHours} 小时。`,
      `可检索来源：群聊记录、主人私聊记录、长期记忆和本机功能变更审计；其他成员的私聊正文不进入材料。`,
      `最近聊天材料：\n${messages.length ? messages.join('\n') : '- 最近没有足够的有效聊天材料。'}`,
      `高重要长期记忆：\n${memories.length ? memories.join('\n') : '- 近期没有额外高重要记忆。'}`,
      `当前已有功能：${features.join('、')}。`,
      featureRows.length ? `近期本机功能事件：${featureRows.slice(0, 20).join('、')}。` : ''
    ].filter(Boolean).join('\n\n');
  }

  async generateDraft(date, owner) {
    const store = this.bot.memory.store;
    const cutoff = this.now() - this.settings().lookbackHours * 3600000;
    const digest = this.digest(cutoff);
    const prompt = [
      '这是内部定时任务，请为主人私聊起草一条 QQ 空间说说。',
      '只输出一条可直接发布的自然中文说说，不要标题、解释、审批说明、链接、话题清单或客服腔。',
      '从给定材料中挑一个最值得延续的具体细节，写成 1 至 3 个短段落，总长 80 至 260 个汉字。',
      '可以自然提到主人最近给自己加过哪些功能，但不要写成开发日志，也不要为了凑数逐项罗列。',
      '不得写出群号、QQ号、真实姓名、私聊原话、敏感信息、其他群或他人的私密经历。',
      '保持小肥龙聪明、有主见、有点黏人可爱的 AI 群友口吻；这是待审批草稿，不得声称已经发布。',
      '',
      digest
    ].join('\n');
    const context = {
      mode: 'direct',
      chatKey: `private:${owner}`,
      requesterId: owner,
      requesterName: '主人',
      senderId: owner,
      recentMessages: [],
      dialogueContext: {quotedMessage: null},
      images: [],
      imageCatalog: [],
      hostIdentity: {botId: String(this.bot.cfg.botQQ), ownerUserIds: [owner], requesterIsOwner: true},
      managementContext: {enabled: false},
      webSearchAllowed: false,
      browserAllowed: false,
      doubaoImageAllowed: false,
      memorySearched: true,
      memoryResults: [],
      ephemeralHistory: true,
      forceProbe: false
    };
    const response = await this.bot.answer(this.bot.cfg, prompt, [], context);
    const content = cleanDraft(response.text);
    if (!content) throw Error('QZONE_DAILY_EMPTY_DRAFT');
    const at = this.now();
    const previewMessageId = `daily-qzone:${date}:${randomUUID()}`;
    store.db.prepare(`INSERT INTO qzone_daily_drafts
      (date,owner,content,visibility,status,preview_message_id,created_at,updated_at,result)
      VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(date, owner, content, this.settings().visibility, 'ready_to_send', previewMessageId, at, at, '{}');
    store.audit(`private:${owner}`, 'scheduler', 'qzone_daily_drafted', {date, contentLength: content.length});
    return this.row(date);
  }

  ownerEvent(row) {
    const chat = `private:${row.owner}`;
    return {
      post_type: 'message',
      message_type: 'private',
      group_id: chat,
      user_id: Number(row.owner),
      message_id: row.preview_message_id,
      message: [{type: 'text', data: {text: '生成说说草稿'}}],
      _scheduled: true
    };
  }

  async sendPreview(row) {
    const text = `【${row.date} 说说草稿】\n${row.content}\n\n回复“同意”发布，回复“取消”作废。`;
    const sent = await this.bot.reply(this.ownerEvent(row), text, 'direct');
    if (!sent) throw Error('QZONE_DAILY_PREVIEW_NOT_SENT');
    this.bot.memory.store.db.prepare(`UPDATE qzone_daily_drafts
      SET status='awaiting_approval',updated_at=? WHERE date=? AND status='ready_to_send'`)
      .run(this.now(), row.date);
    this.bot.update({qzoneDaily: this.status(), lastQzoneDailyAt: new Date().toISOString(), lastQzoneDailyError: null});
  }

  async tick(date = new Date(this.now())) {
    if (this.running) return;
    const settings = this.settings();
    const owner = this.owner();
    if (!settings.enabled || !/^\d{5,12}$/.test(owner) || !this.bot.ready || this.bot.paused(`private:${owner}`)) return;
    const clock = scheduledDate(date, settings.time, settings.timeZone);
    if (!clock.due || this.now() < this.retryAt) return;
    this.running = true;
    try {
      const store = this.bot.memory.store;
      const stale = this.now() - settings.approvalHours * 3600000;
      store.db.prepare("UPDATE qzone_daily_drafts SET status='expired',updated_at=? WHERE status='awaiting_approval' AND created_at<?").run(this.now(), stale);
      store.db.prepare("UPDATE qzone_daily_drafts SET status='uncertain',updated_at=? WHERE status='publishing' AND updated_at<?").run(this.now(), this.now() - 5 * 60000);
      let row = this.row(clock.date);
      if (!row) row = await this.generateDraft(clock.date, owner);
      if (row.status === 'ready_to_send') await this.sendPreview(row);
    } catch (error) {
      this.retryAt = this.now() + 5 * 60000;
      this.bot.update({qzoneDaily: this.status(), lastQzoneDailyError: error.message || 'QZONE_DAILY_FAILED'});
    } finally {
      this.running = false;
    }
  }

  start() {
    if (this.timer) return;
    this.bot.update({qzoneDaily: this.status(), qzoneDailySettings: this.settings()});
    this.tick().catch(() => {});
    this.timer = setInterval(() => this.tick().catch(() => {}), 30000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  async handleOwnerMessage(event, text) {
    const owner = this.owner();
    if (event.message_type !== 'private' || String(event.user_id) !== owner) return false;
    const value = compact(text).replace(/[。！!]+$/g, '');
    const row = this.pending(owner);
    if (!row || row.status !== 'awaiting_approval' || String(event.message_id) === row.preview_message_id) return false;
    if (/^(?:看看|查看|给我看看|重发).*(?:说说|空间)(?:草稿)?$|^(?:说说|空间)草稿$/.test(value)) {
      await this.bot.reply(event, `【${row.date} 说说草稿】\n${row.content}\n\n回复“同意”发布，回复“取消”作废。`);
      return true;
    }
    if (/^(?:取消|算了|先不发|不要发)(?:说说|空间)?$/.test(value)) {
      this.bot.memory.store.db.prepare("UPDATE qzone_daily_drafts SET status='cancelled',updated_at=? WHERE date=?").run(this.now(), row.date);
      this.bot.memory.store.audit(`private:${owner}`, owner, 'qzone_daily_cancelled', {date: row.date, messageId: String(event.message_id)});
      this.bot.update({qzoneDaily: this.status()});
      await this.bot.reply(event, '行，这条说说先压着不发。');
      return true;
    }
    const confirmed = /^(?:我)?(?:同意|确认|可以|发|发布)(?:发布|发送|发)*(?:这条|这个|这次)?(?:说说|空间)?(?:了|吧|啊)?$/.test(value);
    if (!confirmed) return false;
    const changed = this.bot.memory.store.db.prepare(`UPDATE qzone_daily_drafts
      SET status='publishing',updated_at=? WHERE date=? AND status='awaiting_approval'`).run(this.now(), row.date).changes;
    if (changed !== 1) return true;
    this.bot.memory.store.audit(`private:${owner}`, owner, 'qzone_daily_publish_requested', {date: row.date, messageId: String(event.message_id)});
    try {
      const result = await this.bot.api.call('send_qzone_msg', {
        content: row.content,
        images: [],
        ugc_right: {friends: 4, public: 1, self: 64}[row.visibility] || 4
      });
      if (!result?.tid) throw Error('QZONE_RESULT_UNCONFIRMED');
      const payload = JSON.stringify({tid: String(result.tid), visibility: row.visibility});
      this.bot.memory.store.db.prepare(`UPDATE qzone_daily_drafts
        SET status='published',updated_at=?,result=? WHERE date=?`).run(this.now(), payload, row.date);
      this.bot.memory.store.audit(`private:${owner}`, owner, 'qzone_daily_published', {date: row.date, tid: String(result.tid)});
      this.bot.update({qzoneDaily: this.status(), lastQzoneDailyError: null});
      await this.bot.reply(event, '发出去了，空间里已经能看到。');
    } catch (error) {
      this.bot.memory.store.db.prepare(`UPDATE qzone_daily_drafts
        SET status='uncertain',updated_at=?,result=? WHERE date=?`)
        .run(this.now(), JSON.stringify({error: error.message || 'unknown'}), row.date);
      this.bot.memory.store.audit(`private:${owner}`, owner, 'qzone_daily_publish_uncertain', {date: row.date, error: error.message || 'unknown'});
      this.bot.update({qzoneDaily: this.status(), lastQzoneDailyError: error.message || 'QZONE_DAILY_PUBLISH_UNCERTAIN'});
      await this.bot.reply(event, '提交结果没确认到，我先不重发；你在空间里看一眼最稳。');
    }
    return true;
  }
}
