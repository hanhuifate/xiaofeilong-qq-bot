import fs from 'node:fs';
import path from 'node:path';
import { mentionOf } from './bili-owner.mjs';


export const SHARE_FILE = 'bili-shares.json';

export function sharePath(root) {
  return path.join(String(root || '.'), 'data', SHARE_FILE);
}

export class BiliShare {
  constructor({ root = '.', now = Date.now, bot = null, inbox = null, owner = null, budget = null } = {}) {
    this.root = root || '.';
    this.now = now;
    this.bot = bot;
    this.inbox = inbox;
    this.budget = budget;

    this.ownerOf = typeof owner === 'function' ? owner : () => owner;
  }

  #read() {
    try {
      const raw = JSON.parse(fs.readFileSync(sharePath(this.root), 'utf8'));
      return Array.isArray(raw?.items) ? raw : { items: [] };
    } catch { return { items: [] }; }
  }

  #write(data) {
    const file = sharePath(this.root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }


  alreadySent(bvid, via) {
    return this.#read().items.some(item => item.bvid === String(bvid) && item.via === via
      && ['sent', 'queued'].includes(item.state));
  }

  pending() {
    return this.#read().items.filter(item => item.state === 'pending' || item.state === 'failed');
  }

  list(limit = 20) {
    return this.#read().items.slice(-Math.max(1, Math.min(100, Number(limit) || 20))).reverse();
  }


  async share({ bvid, title = '', via = '', note = '', chat = '', source = 'autonomy' } = {}) {
    const id = String(bvid || '').trim();
    if (!/^BV[0-9A-Za-z]{10}$/.test(id)) throw Error('BILI_BVID_INVALID');
    const owner = this.ownerOf() || {};
    const url = `https://www.bilibili.com/video/${id}`;
    const text = [title ? `《${title}》` : id, note.trim()].filter(Boolean).join('：') + '\n' + url;

    const wantQq = via !== 'bili';
    const wantBili = via === 'bili';
    const attempts = [];
    if (wantQq) attempts.push('qq');
    if (wantBili) attempts.push('bili');
    if (!attempts.length) throw Error('SHARE_VIA_INVALID');

    const results = [];
    for (const channel of attempts) {
      if (this.alreadySent(id, channel)) {
        results.push({ via: channel, state: 'skipped', detail: '这条之前已经分享过了，不重复提醒。' });
        continue;
      }
      const record = { id: `share_${this.now().toString(36)}_${channel}`, bvid: id, title, note,
        via: channel, at: this.now(), source: String(source || 'autonomy'), state: 'pending', detail: '' };


      if (channel === 'bili') {
        const account = this.ownerOf() || {};
        if (!account?.verified || !/^\d{3,}$/.test(String(account.mid || ''))) {
          throw Error('SHARE_OWNER_UNVERIFIED: 主人 B 站账号还没核实，不发。');
        }
      }
      try {
        if (channel === 'qq') {
          const target = String(chat || (owner.qq ? `private:${owner.qq}` : ''));
          if (!/^private:\d+$/.test(target)) throw Error('SHARE_QQ_TARGET_MISSING');
          if (!this.bot?.ready) throw Error('SHARE_QQ_OFFLINE');
          const event = { post_type: 'message', message_type: 'private', group_id: target,
            user_id: Number(target.slice(8)), message_id: `share:${id}:${this.now()}`, _scheduled: true,
            message: [{ type: 'text', data: { text: '' } }] };
          const ok = await this.bot.reply(event, text, 'direct');
          if (!ok) throw Error('SHARE_QQ_DELIVERY_FAILED');
          record.state = 'sent';
        } else {

          const account = this.ownerOf() || {};
          if (!account?.verified || !/^\d{3,}$/.test(String(account.mid || ''))) {
            throw Error('SHARE_OWNER_UNVERIFIED: 主人 B 站账号还没核实，不发。');
          }
          if (!this.inbox) throw Error('BILI_INBOX_UNAVAILABLE');
          const result = await this.inbox.replyDm({ talkerId: String(account.mid), text,
            reason: '分享给主人', source: String(source || 'autonomy'), allowStart: true });
          if (result.state === 'sent') record.state = 'sent';
          else if (result.state === 'unknown') record.state = 'unknown';
          else if (result.state === 'blocked') { record.state = 'pending'; record.detail = result.message || result.code || ''; }
          else record.state = 'failed';
          record.receipt = result.receipt || result.msgKey || '';
        }
      } catch (error) {
        const message = String(error?.message || error);

        record.state = /QQ_OFFLINE|QQ_TARGET_MISSING/.test(message) ? 'pending' : 'failed';
        record.detail = message.slice(0, 200);
      }
      const box = this.#read();
      box.items.push(record);
      this.#write(box);
      results.push({ via: channel, state: record.state, detail: record.detail,
        message: record.state === 'sent' ? '已经发给主人了。' : record.state === 'pending'
          ? '这条先留着（' + record.detail.slice(0, 60) + '），等能在那条通路上发再发。' : '这次没发出去：' + record.detail.slice(0, 80) });
    }
    return { results, sent: results.filter(r => r.state === 'sent').length };
  }


  mentionFor(account = this.ownerOf()) {
    return mentionOf(account);
  }
}

export default BiliShare;
