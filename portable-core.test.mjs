import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { OneBot, questionFrom } from './bridge.mjs';
import { isWhitelistedLink } from './qq-text.mjs';

function fakeOneBot(t) {
  const server = http.createServer();
  const sockets = new Set();
  const messages = [];
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 6) {
        const opcode = buffer[0] & 15;
        if (opcode === 8) { socket.destroy(); return; }
        const marker = buffer[1] & 127;
        const header = marker === 126 ? 4 : 2;
        if (marker === 127 || buffer.length < header + 4) return;
        const size = marker === 126 ? buffer.readUInt16BE(2) : marker;
        if (buffer.length < header + 4 + size) return;
        const key = buffer.subarray(header, header + 4);
        const payload = Buffer.from(buffer.subarray(header + 4, header + 4 + size));
        for (let i = 0; i < payload.length; i++) payload[i] ^= key[i % 4];
        buffer = buffer.subarray(header + 4 + size);
        const request = JSON.parse(payload);
        messages.push(request);
        const reply = Buffer.from(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 17 }, echo: request.echo }));
        socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  return { server, messages };
}

test('local WebSocket handshake and clean payload on isolated loopback', {timeout: 2500}, async t => {
  const { server, messages } = fakeOneBot(t);
  await once(server, 'listening');
  const client = new OneBot({ onebotUrl: 'ws://127.0.0.1:' + server.address().port, onebotToken: 'mock' });
  t.after(() => client.close());
  const ready = once(client, 'connected');
  client.connect();
  await ready;
  const record = { id: 'fixture:7:user', role: 'user', at: 1, speaker: 'Fixture', text: 'internal' };
  await assert.rejects(client.call('send_private_msg', { user_id: 7, message: [{ type: 'text', data: { text: JSON.stringify(record) } }] }), /QQ_MESSAGE_EMPTY/);
  assert.equal(messages.length, 0);
  const response = await client.call('send_private_msg', { user_id: 7, message: [{ type: 'text', data: { text: '说明 https://example.org/hidden' } }] });
  assert.equal(response.message_id, 17);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].action, 'send_private_msg');
  assert.equal(messages[0].params.message[0].data.text, '说明');
});

test('OneBot refuses URLs outside its documented loopback boundary', () => {
  const client = new OneBot({ onebotUrl: 'ws://example.invalid:3001', onebotToken: 'mock' });
  assert.throws(() => client.connect(), /LOCAL_ONEBOT_REQUIRED/);
});

test('public config disables broad routing and active integrations', () => {
  const cfg = JSON.parse(fs.readFileSync(new URL('./config.example.json', import.meta.url), 'utf8'));
  assert.equal(cfg.allChats, false);
  assert.equal(cfg.replyEveryMessage, false);
  assert.equal(cfg.memory.enabled, false);
  assert.equal(cfg.moderation.enabled, false);
  assert.equal(cfg.onebotToken, '');
  assert.equal(questionFrom({ post_type:'message', message_type:'group', self_id:7, group_id:999, user_id:18, message:[{type:'text',data:{text:'ignored'}}] }, { ...cfg, botQQ:'7', groups:['88'] }), null);
  assert.equal(isWhitelistedLink('https://allowed.example.evil.test/', ['allowed.example']), false);
});
