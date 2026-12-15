import test from 'node:test';
import assert from 'node:assert/strict';
import { outboundText } from './reply-text-guard.mjs';
import { GroupBot } from './bridge.mjs';

const reply = { shouldReply: true, text: '你好', memoryUpdates: [], mood: { label: 'neutral', intensity: 0 } };
const record = { id: 'fixture:42:user', role: 'user', text: 'not for outbound', speaker: 'Fixture', at: 1 };

test('keeps ordinary text and unrelated JSON', () => {
  assert.equal(outboundText('普通文本'), '普通文本');
  assert.equal(outboundText('{"setting":true}'), '{"setting":true}');
});

test('only publishes the text of a structured reply', () => {
  assert.equal(outboundText(JSON.stringify(reply)), '你好');
  assert.equal(outboundText(JSON.stringify({ ...reply, shouldReply: false })), '');
});

test('does not release raw internal conversation records', () => {
  assert.equal(outboundText(JSON.stringify(record)), '');
  assert.equal(outboundText(JSON.stringify({ recentMessages: [record] })), '');
});

test('QQ transport is not called for internal records and sends only the clean reply', async () => {
  const calls = [];
  const bot = {
    ready: true,
    callSend: GroupBot.prototype.callSend,
    paused: () => false,
    cfg: { maxReplyChars: 300 },
    social: { enabled: false },
    media: { enabled: false },
    memory: {},
    api: { call: async (action, params) => { calls.push([action, params]); return { message_id: 5 }; } },
    update: () => {},
  };
  const event = { message_type: 'private', user_id: 7, message_id: 3 };
  assert.equal(await GroupBot.prototype.reply.call(bot, event, JSON.stringify(record)), false);
  assert.equal(calls.length, 0);
  await GroupBot.prototype.reply.call(bot, event, JSON.stringify(reply));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'send_private_msg');
  assert.deepEqual(calls[0][1].message.filter(s => s.type === 'text').map(s => s.data.text.trim()), ['你好']);
});
