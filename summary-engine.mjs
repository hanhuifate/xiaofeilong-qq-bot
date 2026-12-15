import {
  SUMMARY_SCHEMA, SEGMENT_MAX_MESSAGES, DEFAULT_WORK_RATIO,
  planSegment, summaryInput, coerceSummary, summaryIsUsable, renderSummaries,
  fingerprintEvents, comprehensionMap, compareCursor, coverageRanges, fragmentId,
} from './conversation-summary.mjs';


export class SummaryEngine {
  constructor({store, runSummary, model = '', workRatio = DEFAULT_WORK_RATIO,
    keepRecent = 40, maxMessages = SEGMENT_MAX_MESSAGES, maxChars = 5000,
    maxChunkChars = 24000, maxChunkMessages = 30,
    contextMessages = 0, now = () => Date.now(), minIntervalMs = 30000,
    retryBackoffMs = [60000, 180000, 600000, 1800000]} = {}) {
    this.store = store;
    this.runSummary = runSummary;
    this.model = model;
    this.workRatio = workRatio;
    this.keepRecent = keepRecent;
    this.maxMessages = maxMessages;
    this.maxChars = maxChars;

    this.maxChunkChars = Math.max(2000, Number(maxChunkChars) || 24000);
    this.maxChunkMessages = Math.max(1, Number(maxChunkMessages) || 30);

    this.contextMessages = Number(contextMessages) || 0;
    this.now = now;
    this.minIntervalMs = minIntervalMs;
    this.retryBackoffMs = retryBackoffMs;
    this.lastRunAt = new Map();
    this.failures = new Map();
    this.inFlight = new Set();
    this.lastError = null;
    this.stats = {attempts: 0, committed: 0, failed: 0, discarded: 0, calls: 0, stale: 0, recovered: 0,
      retries: 0, emptyCommitted: 0, usageRows: 0};
  }


  plan(chat, {currentEstimate = 0, limit = 0, now = this.now(), force = false} = {}) {
    if (!this.store || !this.runSummary) return {skip: 'not-configured'};
    const key = String(chat);
    const pending = this.store.summaryTask?.(key) || null;


    const cursorNow = this.store.summaryCursor(key);
    const resuming = !!(cursorNow?.messageId && Number(cursorNow.offset) > 0);


    if (!resuming && pending && pending.status !== 'done' && Number(pending.nextAt) > now && !force) {
      const nearDue = Number(pending.nextAt) - now;

      if (!this.#nearBudget(currentEstimate, limit)) {
        return {skip: 'task-waiting', retryInMs: nearDue, attempts: pending.attempts, reason: pending.reason};
      }
    }
    const last = this.lastRunAt.get(key) || 0;
    if (!force && !resuming && now - last < this.minIntervalMs) return {skip: 'debounced', retryInMs: this.minIntervalMs - (now - last)};
    if (this.inFlight.has(key)) return {skip: 'in-flight'};
    const fail = this.failures.get(key);
    if (fail && fail.attempts > 0 && !force && !resuming) {
      const wait = this.retryBackoffMs[Math.min(fail.attempts, this.retryBackoffMs.length) - 1] || 0;
      if (now - fail.at < wait) return {skip: 'retry-backoff', retryInMs: wait - (now - fail.at), attempts: fail.attempts};
    }
    const cursor = cursorNow;
    const workBudget = limit ? Math.floor(limit * this.workRatio) : 0;
    const nearBudget = this.#nearBudget(currentEstimate, limit);
    const probeLimit = Math.max(this.contextMessages || 0, this.maxMessages) + this.keepRecent + 1;
    let probe = this.store.eventsAfter(key, {after: cursor, limit: probeLimit});


    const backlog = this.contextMessages > 0
      ? probe.length > Math.max(this.keepRecent, this.contextMessages - this.keepRecent)
      : probe.length > this.maxMessages + this.keepRecent;

    const overflowing = probe.length > this.maxChunkMessages + this.keepRecent;

    const resumingNow = !!(cursor?.messageId && Number(cursor.offset) > 0);
    if (!nearBudget && !backlog && !overflowing && !pending && !force && !resumingNow) {
      return {skip: 'nothing-to-summarize', workBudget, waited: probe.length};
    }


    const continueFrom = resuming ? {messageId: cursor.messageId, offset: Number(cursor.offset) || 0} : null;


    if (resuming) {
      const anchor = this.store.eventsAfter(key, {after: null, limit: 2000})
        .find(e => String(e.id) === String(cursor.messageId));
      if (anchor && !probe.some(e => String(e.id) === String(anchor.id))) probe = [anchor, ...probe];
    }
    const segment = planSegment(probe, {chat: key, maxChunkChars: this.maxChunkChars,
      chunkMaxMessages: this.maxChunkMessages, keepRecent: this.keepRecent, cursor: null, continueFrom});
    if (!segment) {

      return {skip: 'nothing-to-summarize', workBudget, backlog, emptyRange: true,
        pending: pending ? {attempts: pending.attempts, nextAt: pending.nextAt} : null};
    }
    return {chat: key, workBudget, cursor, segment, continueFrom,
      reason: nearBudget ? 'near-budget' : (resuming ? 'resume-fragment' : backdrop(pending, force, backlog))};
  }

  #nearBudget(currentEstimate, limit) {
    const budget = limit ? Math.floor(limit * this.workRatio) : 0;
    return budget > 0 && currentEstimate >= budget;
  }


  async run(chat, plan) {
    if (!plan?.segment) return {status: 'skipped', reason: plan?.skip || 'no-segment'};
    const key = String(chat);
    this.inFlight.add(key);
    this.stats.attempts++;

    const versionAtStart = this.store.conversationVersion(key);


    const owner = `p${process.pid}-${this.runSeq = (this.runSeq || 0) + 1}-${this.now()}`;


    const existing = this.store.summaryTask?.(key);
    const heldByOther = existing && existing.status === 'running'
      && Number(existing.leaseUntil) > this.now() && existing.owner && existing.owner !== owner;
    const claimed = existing
      ? this.store.claimSummaryTask?.(key, {owner, leaseMs: this.leaseMs, now: this.now()})
      : {ok: true};
    if (heldByOther || (claimed && claimed.ok === false)) {
      this.inFlight.delete(key);
      return {status: 'skipped', reason: 'lease-taken'};
    }
    this.#markTask(key, {status: 'running', reason: plan.reason || 'run', nextAt: 0,
      startedAt: this.now(), owner, leaseMs: this.leaseMs});
    let leaseLost = false;
    let renewal = null;
    const renew = () => {
      const ok = this.store.renewSummaryLease?.(key, {owner, leaseMs: this.leaseMs, now: this.now()});
      if (ok === false) leaseLost = true;
      return ok !== false;
    };
    try {
      const segment = plan.segment;

      const fingerprint = fingerprintEvents(segment.events);
      const built = summaryInput(segment.chunks, {chat: key, maxChars: this.maxChunkChars + 4000});
      if (built.stats.truncatedSplit) {
        return this.#fail(key, 'chunk_over_budget', `truncatedSplit=${built.stats.truncatedSplit}`,
          null, {owner});
      }
      this.stats.calls++;

      renewal = setInterval(renew, Math.max(1000, Math.floor(this.leaseMs / 3)));
      if (typeof renewal.unref === 'function') renewal.unref();
      let raw;


      const callStartedAt = this.now();
      try {
        raw = await this.runSummary({schema: SUMMARY_SCHEMA, input: built.input, chat: key,
          segment, messageIds: segment.messageIds, chunks: segment.chunks,
          model: this.model, plan});
      } catch (error) {
        return this.#fail(key, 'call_failed', String(error?.message || error).slice(0, 200), null, {owner});
      } finally {
        if (renewal) clearInterval(renewal);
        renewal = null;
      }
      const callMs = Math.max(0, this.now() - callStartedAt);
      if (leaseLost) {
        this.stats.stale++;
        return {status: 'discarded', reason: 'lease_lost'};
      }
      if (raw && raw.ok === false) return this.#fail(key, raw.reason || 'rejected', String(raw.error || '').slice(0, 200), null, {owner});
      const payload = raw && raw.data !== undefined && raw.ok === true ? raw.data : raw;

      const allowed = new Set(segment.messageIds || []);
      const speakerIndex = new Map();
      const selfSpeechIndex = new Map();
      const totals = {};
      for (const chunk of segment.chunks || []) for (const part of chunk.parts || []) {
        speakerIndex.set(part.messageId, part.role === 'assistant' ? 'self' : 'other');
        selfSpeechIndex.set(part.messageId, part.role === 'assistant' ? sentState(part) : 'other');
        if (Number(part.total) > 0) totals[part.messageId] = Number(part.total);
      }
      const summary = coerceSummary(payload, {segment: {from: segment.from, to: segment.to,
        messageIds: segment.messageIds}, model: this.model, at: this.now(),
        allowedSourceIds: allowed, speakerIndex, selfSpeechIndex, messageIds: segment.messageIds,
        fullyRead: (segment.coverage?.partialTail || false) === false,
        readRanges: coverageRanges(segment), sourceTotals: totals});
      if (!summaryIsUsable(summary)) {
        return this.#fail(key, 'sources_rejected',
          `blockers=${(summary.sourcing?.blockers || []).join(',')}`.slice(0, 200),
          {sourcing: summary.sourcing}, {owner});
      }

      const versionNow = this.store.conversationVersion(key);
      if (versionNow !== versionAtStart) {
        this.stats.stale++;
        this.store.finishSummaryTask?.(key, {owner, status: 'done', reason: 'conversation_changed', now: this.now()});
        return {status: 'discarded', reason: 'conversation_changed'};
      }


      const probeRows = this.store.eventsAfter(key, {after: null, limit: 2000});
      const byId = new Map(probeRows.map(e => [String(e.id), e]));
      const stillThere = (segment.events || []).map(e => byId.get(String(e.id))).filter(Boolean);
      const fingerprintNow = fingerprintEvents(stillThere);
      if (stillThere.length !== (segment.events || []).length || fingerprintNow !== fingerprint) {
        this.stats.stale++;
        this.store.finishSummaryTask?.(key, {owner, status: 'pending', reason: 'source_changed',
          nextAt: this.now() + 5000, attempts: 0, lastKind: 'source_changed', now: this.now()});
        return {status: 'discarded', reason: 'source_changed'};
      }
      const usage = raw?.usage || null;

      const fragmentIds = (segment.chunks || []).flatMap(c => (c.parts || []).map(p =>
        fragmentId({chat: key, messageId: p.messageId, version: fingerprintNow, from: p.from, to: p.to})));


      const result = this.store.commitSummary(key, {segment: {...segment,
          ...(segment.to ? {} : {advanceCursor: false})},
        summary, model: this.model,

        expectedCursor: plan.cursor ? {...plan.cursor,
          offset: Number(plan.cursor.offset) || 0,
          messageId: plan.cursor.messageId || ''} : null,
        expectedVersion: versionAtStart,
        messageIds: segment.messageIds, completeMessageIds: segment.completeMessageIds,
        readRange: {read: segment.coverage.read, deferred: segment.coverage.deferred,
          chars: segment.coverage.chars, partialTail: segment.coverage.partialTail},
        fingerprint: fingerprintNow, fragmentIds,

        durationMs: callMs, usage});
      if (!result.ok) {
        if (['cursor_moved', 'conversation_changed'].includes(result.reason)) {
          this.stats.discarded++;
          this.store.finishSummaryTask?.(key, {owner, status: 'done', reason: result.reason, now: this.now()});
          return {status: 'discarded', reason: result.reason};
        }
        return this.#fail(key, result.reason, result.error || '', null, {owner});
      }
      this.stats.committed++;
      if (summary.empty) this.stats.emptyCommitted++;
      this.lastRunAt.set(key, this.now());
      this.failures.delete(key);


      this.stats.usageRows = (this.stats.usageRows || 0);
      let usageRecorded = null;
      try {
        const rec = this.store.recordUsage?.({id: result.id, chat: key, usage,
          details: {route: 'summary', model: this.model, ms: callMs,
            covered: (segment.messageIds || []).length, chars: segment.coverage.chars,
            reason: plan.reason || null}});
        usageRecorded = !!rec?.ok;
        if (rec?.ok) this.stats.usageRows++;
      } catch {                      }

      const moreLeft = segment.coverage.deferred > 0 || segment.coverage.partialTail;
      const deferNext = moreLeft ? Math.max(30000, this.minIntervalMs) : null;
      this.store.finishSummaryTask?.(key, {owner, status: moreLeft ? 'pending' : 'done',
        reason: 'committed', nextAt: deferNext ? this.now() + deferNext : 0, attempts: 0,
        lastKind: 'committed', now: this.now()});
      return {status: 'committed', id: result.id, duplicate: !!result.duplicate,
        covered: (segment.messageIds || []).length, advanced: !!segment.to,
        coverage: segment.coverage, usage, usageRecorded, durationMs: callMs, reason: plan.reason || null,
        empty: !!summary.empty,
        sources: {checked: true, rejected: summary.sourcing?.rejected || 0,
          selfRejected: summary.sourcing?.selfRejected || []},
        input: built.stats, fingerprint: fingerprintNow,
        from: segment.from.id, to: segment.to?.id || null,
        nextOffset: segment.nextOffset || null, deferNext};
    } finally {
      if (renewal) clearInterval(renewal);
      this.inFlight.delete(key);
    }
  }


  #fail(key, kind, message = '', extra = null, {owner = ''} = {}) {
    this.stats.failed++;


    const persisted = this.store?.summaryTask?.(key) || null;
    const prev = this.failures.get(key) || {attempts: 0};
    const attempts = Math.max(prev.attempts, Number(persisted?.attempts) || 0) + 1;
    const wait = this.retryBackoffMs[Math.min(attempts, this.retryBackoffMs.length) - 1] || 0;
    this.failures.set(key, {attempts, at: this.now(), kind, message, retryInMs: wait});
    this.lastError = {at: this.now(), chat: key, kind, message: String(message).slice(0, 200)};

    const fin = owner ? this.store?.finishSummaryTask?.(key, {owner, status: 'pending', reason: kind,
      nextAt: this.now() + wait, attempts, lastKind: kind, now: this.now()}) : null;
    if (!fin || fin.ok === false) this.#markTask(key, {status: 'pending', reason: kind,
      nextAt: this.now() + wait, attempts});
    return {status: 'failed', reason: kind, retryable: true, attempts, retryInMs: wait,
      ...(extra || {})};
  }

  #markTask(key, patch) {
    try {
      this.store?.upsertSummaryTask?.(String(key), {...patch, at: this.now()});
    } catch {                      }
  }


  dueTasks({now = this.now(), limit = 10} = {}) {
    const rows = this.store?.dueSummaryTasks?.(now, limit) || [];
    return rows.map(row => ({chat: row.chat, dueAt: row.next_at, attempts: row.attempts, reason: row.reason}));
  }


  async drain({now = this.now(), limit = 5, onResult = null, budget = null} = {}) {
    const results = [];


    const due = this.dueTasks({now, limit});
    const busy = new Set(due.map(t => t.chat));
    const chats = this.store?.chats?.() || [];
    for (const chat of chats) {
      if (busy.has(chat) || this.inFlight.has(chat)) continue;
      const task = this.store.summaryTask(chat);

      if (task && task.status === 'pending' && Number(task.nextAt) > now) continue;
      if (task && task.status === 'running' && Number(task.leaseUntil) > now) continue;
      const cursor = this.store.summaryCursor(chat);
      const resuming = !!(cursor?.messageId && Number(cursor.offset) > 0);
      const backlog = this.store.eventsAfter(chat, {after: cursor, limit: this.maxChunkMessages + this.keepRecent + 1});
      if (!resuming && backlog.length <= this.maxChunkMessages + this.keepRecent) continue;
      due.push({chat, attempts: task?.attempts || 0, reason: 'swept', next_at: now});
      busy.add(chat);
    }
    for (const task of due.slice(0, limit)) {
      if (this.inFlight.has(task.chat)) continue;
      const plan = this.plan(task.chat, {currentEstimate: budget?.estimate || 0, limit: budget?.limit || 0,
        now, force: true});
      if (!plan?.segment) {


        if (plan?.emptyRange || plan?.skip === 'nothing-to-summarize') {
          const task0 = this.store.summaryTask?.(task.chat);
          if (task0 && task0.status !== 'done') {
            this.store.closeSummaryTask?.(task.chat, {reason: plan?.emptyRange
              ? 'no-readable-range' : 'nothing-to-summarize', now});
          }
        }
        results.push({chat: task.chat, status: 'skipped', reason: plan?.skip || 'no-segment'});
        continue;
      }
      this.stats.recovered++;
      const result = await this.run(task.chat, plan);
      results.push({chat: task.chat, ...result});
      if (onResult) { try { onResult(task.chat, result); } catch {                 } }
    }
    return results;
  }


  summaryFor(chat, opts = {}) {
    const rows = this.store?.summarySegments?.(String(chat)) ?? this.store?.summaries(String(chat), 500) ?? [];
    if (!rows.length) return null;
    return renderSummaries(rows, {maxChars: this.maxChars, ...opts});
  }


  summaryView(chat, opts = {}) {
    const rows = this.store?.summarySegments?.(String(chat)) || [];
    if (!rows.length) return {text: null, segments: 0, shown: 0, notShown: 0, bytes: 0};
    const text = renderSummaries(rows, {maxChars: this.maxChars, ...opts});
    let shown = 0;
    try {
      const packet = JSON.parse(text);
      const ids = new Set();
      for (const c of packet.conclusions || []) for (const id of c.sourceIds || []) ids.add(String(id));
      for (const t of packet.topics || []) for (const id of t.sources || []) ids.add(String(id));
      shown = ids.size;
    } catch { shown = 0; }
    const processed = comprehensionMap({segments: rows}).processedMessages;
    return {text, segments: rows.length, shown, notShown: Math.max(0, processed - shown),
      bytes: Buffer.byteLength(text, 'utf8'), processedMessages: processed};
  }


  coverage(chat) {
    const key = String(chat);
    const cursor = this.store?.summaryCursor(key) || null;
    const segments = this.store?.summarySegments?.(key) || [];
    let uncovered = 0;
    try {
      uncovered = this.store.eventsAfter(key, {after: cursor, limit: 5000}).length;
    } catch { uncovered = -1; }
    const map = comprehensionMap({segments, cursor, uncoveredTail: uncovered});
    return {cursor, segments: segments.length, uncovered,
      processedMessages: map.processedMessages, ranges: map.ranges,
      invalidated: this.store?.db?.prepare('SELECT count(*) n FROM conversation_summaries WHERE chat=? AND status=?')
        ?.get(key, 'invalidated')?.n ?? null,
      version: this.store?.conversationVersion?.(key) ?? null,
      task: this.store?.summaryTask?.(key) || null,
      lastFailure: this.failures.get(key) || null};
  }

  diagnostics() {
    return {...this.stats, workRatio: this.workRatio, keepRecent: this.keepRecent,
      maxChunkChars: this.maxChunkChars, maxChunkMessages: this.maxChunkMessages,
      model: this.model || null, lastError: this.lastError,
      due: (() => { try { return this.dueTasks({limit: 20}).length; } catch { return null; } })()};
  }
}

function backdrop(pending, force, backlog) {
  if (force && pending) return 'pending-task';
  if (backlog) return 'backlog';
  return pending ? 'pending-task' : 'manual';
}


function sentState(part) {
  const flag = part?.delivery || part?.sentState || part?.status || '';
  if (flag === 'sent' || flag === 'delivered' || flag === 'accepted') return 'sent';
  if (flag === 'draft' || flag === 'candidate' || flag === 'rejected' || flag === 'unsent') return 'draft';
  if (flag === 'quote' || flag === 'quoted') return 'quote';
  if (flag === 'roleplay') return 'roleplay';

  const text = String(part?.text || '');
  if (/^\s*[【\[]\s*(草稿|候选|未发送|未采用)/.test(text)) return 'draft';
  if (/^\s*(?:（|\()\s*(角色扮演|假设|假如)/.test(text)) return 'roleplay';
  if (/^[“"「『].{0,200}[”"」』]\s*$/.test(text) && /她说|他说|你说|有人说/.test(text)) return 'quote';
  return 'sent';
}
