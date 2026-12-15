import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRefs, applyRefs } from './memory-refs.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
export const EXTRACTION_SCHEMA = path.join(root, 'memory-extract.schema.json');


const TRANSIENT = /^(?:CODEX_TIMEOUT|CODEX_NETWORK|CODEX_FAILED|CODEX_START_FAILED|CODEX_OUTPUT_LIMIT)$/;
const sleep = ms => ms > 0
  ? new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); })
  : Promise.resolve();

const INSTRUCTIONS = [
  '你是聊天记录整理器。只输出 JSON，不解释。',
  '先对消息做四步判断：①规则初筛（重复、无内容、机器人自己的话、敏感信息一律不记）；②语义分类；③证据核对（sourceIds 只能填消息里真实存在的 id）；④价值定级（importance 与 confidence 分开打）。',
  '语义分类映射到 kind：个人偏好→preference；长期事实/身份→longterm；共同经历/群内梗→episodic；社交边界（不希望被叫的外号、要求停止的玩笑、明确的界限）→boundary；对先前说法的纠正→correction。',
  '明确不记：寒暄、玩笑起哄与反话、一次性情绪或临时事件、猜测、机器人自己的说法、任何敏感信息（密码、验证码、密钥、住址、证件号、联系方式）；旁人转述只有在确有长期价值时才记，并标 sourceKind=third_party。',
  '社交边界、纠正、重要约定即使出现次数少、文本短也**必须**记录（kind=boundary/correction），不要省略。',
  '每条必须给出 sourceIds，只能填该条消息前面的短引用（M01、M02…），至少包含一条 user 消息的引用；填不出就不要写这一条。不要把整条长 id 抄回来。',
  'userId 只填该事实对应发言者的短引用（U01、U02…），不要填 QQ 号，不要凭昵称猜人；群体共同经历与外部资料留空字符串。',
  'importance 与 confidence 是独立两维：importance 取 0-100 表示长期保存价值（日常小事 10-30、稳定偏好 40-60、重要约定或身份 70-90；低于 5 说明不值得记，直接省略这条）；confidence 取 0-100 表示来源与证据的可信程度（本人自述高、旁人转述或推断低）。不要因为拿不准来源就压低 importance。',
  'sourceKind 标来源性质：self=本人自述；third_party=旁人转述；joke=玩笑起哄；inference=你的推断；external=外部资料（text 里必须带网址，userId 留空，不算群友自述）。',
  '同一主题用相同 key，便于后续更新。没有值得记录的返回 {"memories":[]}。'
].join('\n');


export class MemoryExtractor {
  constructor(cfg, { store, society, call, update = () => {}, notify = null, ready = null }) {
    this.cfg = cfg; this.store = store; this.society = society; this.call = call; this.update = update;


    this.notify = notify; this.ready = ready;
    this.settings = { enabled: true, intervalMinutes: 30, idleMinutes: 20, minMessages: 6,
      maxMessages: 40, maxChatsPerTick: 2, failureLimit: 3, retries: 2, retryDelayMs: 3000,
      cooldownMinutes: 10, escalateAfter: 3, ...(cfg.memory?.extract || {}) };
    this.running = false;
  }
  start() {
    if (!this.settings.enabled || !this.store?.db) return false;
    const every = Math.max(5, Number(this.settings.intervalMinutes) || 30) * 60000;
    this.timer = setInterval(() => this.tick().catch(() => {}), every);
    this.timer.unref?.();


    this.tick().catch(() => {});
    return true;
  }
  stop() { clearInterval(this.timer); }
  cursorKey(chat) { return `extractAt:${chat}`; }
  cooldownKey(chat) { return `extractCooldown:${chat}`; }

  inCooldown(chat, now = Date.now()) {
    return Number(this.store.setting('global', this.cooldownKey(chat)) || 0) > now;
  }
  transient(message) { return TRANSIENT.test(String(message || '').trim()); }

  async callModel(chat, prompt) {
    const attempts = Math.max(0, Math.min(5, Number(this.settings.retries) || 0));
    let last;
    for (let attempt = 0; attempt <= attempts; attempt++) {
      try { return await this.call(prompt); }
      catch (failure) {
        last = failure;


        if (failure?.noRetry || !this.transient(failure?.message) || attempt === attempts) break;
        this.update({ lastMemoryExtractAt: new Date().toISOString(), lastMemoryExtractChat: String(chat),
          lastMemoryExtractRetry: attempt + 1, lastMemoryExtractError: String(failure?.message || '') });
        await sleep(Math.max(0, Number(this.settings.retryDelayMs) || 0) * (attempt + 1));
      }
    }
    throw last;
  }

  pendingChats(now = Date.now()) {
    const rows = this.store.db.prepare('SELECT chat, MAX(at) AS last FROM chat_events GROUP BY chat').all();
    const idle = Math.max(1, Number(this.settings.idleMinutes) || 20) * 60000;
    const out = [];
    for (const row of rows) {
      const chat = String(row.chat);
      if (!/^(?:private:)?\d+$/.test(chat)) continue;
      const last = Number(row.last) || 0;
      if (now - last < idle) continue;
      if (this.inCooldown(chat, now)) continue;
      const cursor = Number(this.store.setting('global', this.cursorKey(chat)) || 0);
      if (last <= cursor) continue;
      out.push({ chat, last });
    }


    return out.sort((a, b) => b.last - a.last).map(x => x.chat);
  }
  recentMessages(chat, limit) {
    const cursor = Number(this.store.setting('global', this.cursorKey(chat)) || 0);
    const since = cursor || Date.now() - 86400000;
    const rows = this.store.db.prepare(`SELECT data FROM chat_events
      WHERE chat=? AND at>? AND role IN ('user','assistant') ORDER BY at LIMIT ?`)
      .all(String(chat), since, limit);
    const out = [];
    for (const row of rows) {
      let item; try { item = JSON.parse(row.data); } catch { continue; }
      if (typeof item.text !== 'string' || !item.text.trim()) continue;
      if (/^\[(?:图片|语音|表情|合并转发)/.test(item.text.trim())) continue;
      if (/:(?:image|poke):/.test(String(item.id))) continue;
      out.push(item);
    }
    return out;
  }
  buildPrompt(chat, messages) {
    const refs = buildRefs(messages);


    const speakers = refs.lines.filter(x => x.userRef)
      .filter((x, i, all) => all.findIndex(y => y.userRef === x.userRef) === i)
      .map(x => `${x.userRef}=${x.row.speaker || x.row.user}`);
    const lines = refs.lines.map(x => {
      const who = x.row.role === 'user' ? (x.userRef || 'U?') + '(' + (x.row.speaker || x.row.user || '群友') + ')' : '机器人';
      return `[${x.ref}] ${who}：${String(x.row.text).replace(/\s+/g, ' ').slice(0, 400)}`;
    });
    return `${INSTRUCTIONS}\n\n发言人对照：${speakers.join('，') || '无'}\n\n对话（${String(chat).startsWith('private:') ? '私聊' : '群聊'}）：\n${lines.join('\n')}\n\n只输出 JSON。`;
  }
  advance(chat, at) { this.store.setting('global', this.cursorKey(chat), Number(at) || Date.now()); }
  failureKey(chat) { return `extractFailures:${chat}`; }
  notifiedKey(chat) { return `extractNotified:${chat}`; }
  notified(chat) { return !!Number(this.store.setting('global', this.notifiedKey(chat)) || 0); }
  markNotified(chat, on) {
    try { this.store.setting('global', this.notifiedKey(chat), on ? Date.now() : 0); } catch { }
  }


  async escalate(chat, failures, error) {
    const after = Math.max(1, Number(this.settings.escalateAfter) || 3);
    if (!this.notify || failures < after || this.notified(chat)) return;
    this.markNotified(chat, true);
    try { this.store.audit(chat, 'scheduler', 'memory_extract_degraded', { failures, error: String(error || '').slice(0, 120) }); } catch { }
    try { await this.notify({ chat: String(chat), failures, error: String(error || '') }); } catch {               }
  }
  noteError(chat, message, { stage = '', ms = 0, detail = '' } = {}) {
    const text = String(message || 'MEMORY_EXTRACT_FAILED').slice(0, 180);


    const tail = String(detail || '').slice(0, 200);
    try { this.store.audit(chat, 'scheduler', 'memory_extract_failed', { error: text, stage, ms, ...(tail ? { detail: tail } : {}) }); } catch {}
    this.update({ lastMemoryExtractAt: new Date().toISOString(), lastMemoryExtractChat: String(chat),
      lastMemoryExtractError: text, ...(stage ? { lastMemoryExtractStage: stage } : {}),
      ...(ms ? { lastMemoryExtractMs: ms } : {}), ...(tail ? { lastMemoryExtractDetail: tail } : {}) });
  }

  errorKind(message) {
    const text = String(message || '');
    return /^[A-Z][A-Z0-9_]+$/.test(text) ? text : (text ? 'UNKNOWN' : '');
  }
  recordRun(chat, run) {
    try {
      this.store.recordExtractRun({ chat, ...run,
        errorKind: run.errorKind || this.errorKind(run.error) });
    } catch {                                                          }
  }

  badWindow(chat, messages, { stage = 'parse', ms = 0 } = {}) {
    const key = this.failureKey(chat);
    const failures = (Number(this.store.setting('global', key)) || 0) + 1;
    const limit = Math.max(1, Number(this.settings.failureLimit) || 3);
    this.store.setting('global', key, failures);
    this.noteError(chat, `MEMORY_EXTRACT_INVALID_JSON (${failures}/${limit})`, { stage, ms });
    if (failures < limit) return 0;
    const last = Number(messages.at(-1)?.at) || Date.now();
    this.advance(chat, last);
    this.store.setting('global', key, 0);
    try { this.store.setting('global', this.cooldownKey(chat), 0); } catch { }
    try { this.store.audit(chat, 'scheduler', 'memory_extract_skipped',
      { reason: 'INVALID_JSON', failures, skippedMessages: messages.length, until: last }); } catch {}
    return 0;
  }
  async tick() {
    if (this.running || !this.settings.enabled) return { skipped: 'busy' };


    if (this.ready && !this.ready()) {
      this.update({ lastMemoryExtractAt: new Date().toISOString(), lastMemoryExtractSkipped: 'offline' });
      return { skipped: 'offline' };
    }
    this.running = true;
    try {
      const chats = this.pendingChats().slice(0, Math.max(1, Number(this.settings.maxChatsPerTick) || 2));


      this.update({ lastMemoryExtractAt: new Date().toISOString(), lastMemoryExtractChat: chats[0] || '',
        lastMemoryExtractScanned: chats.length, lastMemoryExtractCount: 0, lastMemoryExtractError: null,
        lastMemoryExtractSkipped: null });
      let extracted = 0, error = null;
      for (const chat of chats) {
        try { extracted += await this.run(chat); }
        catch (failure) { error = failure?.message || 'MEMORY_EXTRACT_FAILED'; }
      }
      this.update({ lastMemoryExtractAt: new Date().toISOString(),
        lastMemoryExtractChat: chats.at(-1) || '', lastMemoryExtractCount: extracted,
        lastMemoryExtractScanned: chats.length, lastMemoryExtractError: error });
      return { chats: chats.length, extracted, error };
    } finally { this.running = false; }
  }
  async run(chat) {
    const started = Date.now();
    const messages = this.recentMessages(chat, Math.max(6, Number(this.settings.maxMessages) || 40));

    if (messages.length < Math.max(2, Number(this.settings.minMessages) || 6)) return 0;
    const refs = buildRefs(messages);
    let raw;
    try { raw = await this.callModel(chat, this.buildPrompt(chat, messages)); }
    catch (failure) {


      const failures = (Number(this.store.setting('global', this.failureKey(chat))) || 0) + 1;
      try { this.store.setting('global', this.failureKey(chat), failures); } catch { }
      const minutes = Math.min(60, Math.max(1, Number(this.settings.cooldownMinutes) || 10) * 2 ** (failures - 1));
      try { this.store.setting('global', this.cooldownKey(chat), Date.now() + minutes * 60000); } catch { }
      this.noteError(chat, failure?.message || 'MEMORY_EXTRACT_CALL_FAILED', { stage: 'call', ms: Date.now() - started, detail: failure?.detail || '' });
      this.recordRun(chat, { status: 'error', error: failure?.message || 'MEMORY_EXTRACT_CALL_FAILED',
        durationMs: Date.now() - started });
      await this.escalate(chat, failures, failure?.message || 'MEMORY_EXTRACT_CALL_FAILED');
      throw failure;
    }
    const value = typeof raw === 'string' ? raw : (raw?.text ?? raw);
    let parsed;
    try { parsed = typeof value === 'string' ? JSON.parse(value) : value; }
    catch {
      this.recordRun(chat, { status: 'invalid_json', error: 'MEMORY_EXTRACT_INVALID_JSON', durationMs: Date.now() - started });
      return this.badWindow(chat, messages, { stage: 'parse', ms: Date.now() - started });
    }


    const items = applyRefs(Array.isArray(parsed?.memories) ? parsed.memories : [], refs);
    const evidence = messages.map(row => ({ ...row, text: String(row.text) }));
    const requester = String(evidence.filter(row => row.role === 'user').at(-1)?.user || '');
    const metrics = { candidates: items.length };
    const learned = this.society.ingestMemories(chat, items, evidence, requester, {}, metrics);
    this.store.setting('global', this.failureKey(chat), 0);
    this.markNotified(chat, false);
    try { this.store.setting('global', this.cooldownKey(chat), 0); } catch { }
    this.advance(chat, evidence.at(-1)?.at);
    this.recordRun(chat, { status: 'ok', durationMs: Date.now() - started, candidates: metrics.candidates,
      accepted: metrics.accepted, deduped: metrics.deduped, rejected: metrics.rejected, corrections: metrics.corrections,
      rejectedReasons: metrics.rejectedReasons });
    this.update({ lastMemoryExtractAt: new Date().toISOString(),
      lastMemoryExtractChat: String(chat), lastMemoryExtractCount: learned.length,
      lastMemoryExtractError: null, lastMemoryExtractStage: 'done', lastMemoryExtractMs: Date.now() - started,
      ...(learned.length ? { lastMemoryExtractSuccessAt: new Date().toISOString() } : {}) });
    return learned.length;
  }
}
