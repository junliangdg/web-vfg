import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { resolve } from 'node:path';
import { nativeFixture } from './native-host-fixture.mjs';

// WebSocket.send() cannot choose FIN boundaries. Use a masked loopback client for the uplink only.
const event = (target, name) => once(target, name, { signal: AbortSignal.timeout(15000) });
async function openUpload(session) {
  const req = request({ host: '127.0.0.1', port: session.port, path: '/frames?ticket=' + session.directTicket,
    headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: 'http://127.0.0.1:18819',
      'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') } });
  req.end();
  const [response, socket] = await event(req, 'upgrade');
  assert.equal(response.statusCode, 101);
  return socket;
}

function fragment(opcode, payload = Buffer.alloc(0)) {
  assert.ok(payload.length <= 65535);
  const frame = Buffer.alloc((payload.length < 126 ? 6 : 8) + payload.length);
  frame[0] = opcode;
  frame[1] = 128 | Math.min(126, payload.length);
  if (payload.length >= 126) frame.writeUInt16BE(payload.length, 2);
  const mask = randomBytes(4), offset = frame.length - payload.length;
  mask.copy(frame, offset - 4);
  for (let i = 0; i < payload.length; i++) frame[offset + i] = payload[i] ^ mask[i % 4];
  return frame;
}

const width = 800, height = 450;
const packet = Buffer.alloc(12 + width * height * 1.5, 128);
packet.writeUInt32LE(3);
packet.writeDoubleLE(1.25, 4);
const { host, closed, rpc, socket } = await nativeFixture({}, process.argv[2] && resolve(process.argv[2]));
async function check(mode) {
  const session = await rpc('start', { width, height });
  assert.ok(session.directTicket, JSON.stringify(session));
  const up = await openUpload(session);
  const down = socket(session.outputPort, 'output', session.outputTicket);
  let ack = Buffer.alloc(0);
  up.on('data', chunk => { ack = Buffer.concat([ack, chunk]); });
  try {
    await event(down, 'open');
    const config = event(down, 'message');
    up.write(fragment(0x81, Buffer.from(JSON.stringify({ type: 'configure', generation: 1, width, height }))));
    assert.equal(JSON.parse((await config)[0].data).generation, 1);
    const end = mode === 'short' ? packet.length - 1 : packet.length;
    up.write(fragment(2, packet.subarray(0, 5)));
    up.write(fragment(0, packet.subarray(5, 13)));
    for (let i = 13; i < end; i += 60000)
      up.write(fragment(0, packet.subarray(i, Math.min(i + 60000, end))));
    // A pong proves the Host reached the end of the payload while FIN is still outstanding.
    up.write(fragment(0x89));
    while (ack.length < 2) await event(up, 'data');
    assert.deepEqual(ack, Buffer.from([0x8a, 0]), 'expected only a pong before FIN');
    ack = Buffer.alloc(0);
    if (mode === 'disconnect') {
      const disconnected = event(down, 'close');
      up.destroy();
      await disconnected;
      return;
    }
    const result = event(down, 'message');
    up.write(fragment(0x80, Buffer.alloc(mode === 'long' ? 1 : 0)));
    const [{ data }] = await result;
    if (mode === 'complete') {
      assert.equal(new DataView(data).getUint32(32, true), 1);
      while (ack.length < 2 || ack.length < 2 + ack[1]) await event(up, 'data');
      assert.equal(ack[0], 0x81);
      assert.deepEqual(JSON.parse(ack.subarray(2)), { accepted: 1.25 });
    } else {
      assert.equal(JSON.parse(data).errorCode, 'invalid_frame');
      assert.equal(ack.length, 0);
    }
  } finally {
    up.destroy();
    down.close();
    await rpc('stop', { sessionId: session.sessionId });
  }
}

try {
  for (const mode of ['short', 'long', 'disconnect', 'complete']) await check(mode);
  console.log('Split header, fragmented pixels, exact length, FIN, disconnect and restart passed.');
} finally {
  host.stdin.end();
  await closed;
}
