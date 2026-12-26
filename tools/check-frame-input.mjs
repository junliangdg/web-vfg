import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { resolve } from 'node:path';
import { nativeFixture } from './native-host-fixture.mjs';

// WebSocket.send() cannot choose FIN boundaries. Use a masked loopback client for the uplink only.
function event(target, name) {
  const failure = new Error(`Wait for ${target.constructor.name}.${name} failed`);
  return once(target, name, { signal: AbortSignal.timeout(20000) }).catch(cause => {
    failure.cause = cause;
    throw failure;
  });
}
async function openRaw(port, endpoint, ticket) {
  const req = request({ host: '127.0.0.1', port, path: '/' + endpoint + '?ticket=' + ticket,
    headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: 'http://127.0.0.1:18819',
      'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') } });
  req.end();
  req.on('response', response => req.destroy(Error('Upgrade rejected with HTTP ' + response.statusCode)));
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
  const up = await openRaw(session.port, 'frames', session.directTicket);
  const down = socket(session.outputPort, 'output', session.outputTicket);
  let ack = Buffer.alloc(0);
  up.on('data', chunk => { ack = Buffer.concat([ack, chunk]); });
  try {
    await event(down, 'open');
    const config = event(down, 'message');
    up.write(fragment(0x81, Buffer.from(JSON.stringify({ type: 'configure', generation: 1, width, height, output: 'midpoint-v1' }))));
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
      assert.equal(data.byteLength, 56);
      assert.equal(new DataView(data).getUint32(32, true), 0);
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

async function checkCloseDeadline(output) {
  const session = await rpc('start', { width, height });
  const up = await openRaw(session.port, 'frames', session.directTicket);
  const down = await openRaw(session.outputPort, 'output', session.outputTicket);
  try {
    // Read the diagnostic but deliberately never answer the WebSocket close.
    const chunks = [];
    down.on('data', chunk => chunks.push(chunk));
    // Windows can report a TCP reset on the hard deadline.
    const ended = Promise.all([up, down].map(socket => event(socket, 'close').catch(error => {
      if (error.cause?.code !== 'ECONNRESET') throw error;
    })));
    up.resume();
    const start = performance.now();
    up.write(fragment(0x81, Buffer.from(JSON.stringify({ type: 'configure', generation: 1,
      width, height, output }))));
    await ended;
    const elapsed = performance.now() - start;
    assert.match(Buffer.concat(chunks).toString(), /invalid_configuration/);
    assert.ok(elapsed >= 1900 && elapsed < 3500, 'Expected bounded close after 2 s, measured ' + elapsed);
  } finally {
    up.destroy();
    down.destroy();
    await rpc('stop', { sessionId: session.sessionId });
  }
}

async function checkOutputGenerations() {
  const session = await rpc('start', { width, height });
  assert.ok(session.directTicket && session.outputTicket, 'Missing local session');
  const up = socket(session.port, 'frames', session.directTicket);
  await event(up, 'open');
  const down = socket(session.outputPort, 'output', session.outputTicket);
  try {
    await event(down, 'open');
    for (const generation of [1, 2, 3]) {
      console.log('Checking output generation', generation);
      const config = event(down, 'message');
      up.send(JSON.stringify({ type: 'configure', generation, width, height,
        output: 'midpoint-v1', ...(generation === 2 && { gapReferenceV1: true }) }));
      const settings = JSON.parse((await config)[0].data);
      assert.equal(settings.gapReferenceV1, generation === 2);
      assert.equal(settings.generation, generation);
      assert.equal(settings.pixelFormat, 'hevc-midpoint-v1');
      assert.ok(settings.annexB && !settings.init);
      const profile = generation === 2;
      up.send(JSON.stringify({ type: 'profile', enabled: profile }));
      let tick = 0;
      for (let index = 0; index < 5; index++) {
        const reset = index === 0 || index === 3;
        const ack = event(up, 'message'), reply = event(down, 'message');
        const pts = 1 + index / 30;
        const permit = generation === 2 && (index === 1 || index === 4);
        packet.writeUInt32LE(reset ? 3 : permit ? 1026 : 2);
        packet.writeDoubleLE(pts, 4);
        up.send(packet);
        const [[ackMessage], [{ data }]] = await Promise.all([ack, reply]);
        assert.deepEqual(JSON.parse(ackMessage.data), { accepted: pts });
        const header = new DataView(data);
        const pictures = reset ? 1 : 2;
        assert.ok(header.getFloat32(0, true) >= 0);
        assert.ok(header.getFloat64(4, true) >= header.getFloat64(20, true));
        assert.ok(header.getFloat64(20, true) > 0);
        assert.equal(header.getUint32(28, true), profile ? index + 1 : 0);
        if (profile) assert.ok(header.getFloat64(12, true) >= header.getFloat64(4, true));
        else assert.equal(header.getFloat64(12, true), 0);
        assert.equal(header.getUint32(32, true), pictures - 1);
        assert.equal(header.getFloat32(44, true), 0);
        if (reset) assert.equal(header.getFloat32(40, true), 0);
        assert.equal(header.getUint32(48, true), tick);
        assert.equal(header.getUint32(52, true), 1500);
        assert.equal(data.byteLength === 56, reset);
        if (index === 1 || index === 4) {
          const bytes = new Uint8Array(data, 56);
          const kinds = [];
          for (let i = 2; i + 1 < bytes.length; i++) {
            if (!bytes[i-2] && !bytes[i-1] && bytes[i] === 1) kinds.push((bytes[i+1] >> 1) & 63);
          }
          if (permit && index === 4) assert.ok(kinds.includes(1) && !kinds.includes(19) && !kinds.includes(20));
          else assert.ok(kinds.includes(32) && (kinds.includes(19) || kinds.includes(20)), 'Expected VPS and IDR');
        }
        tick += pictures * 1500;
      }
    }
  } finally {
    up.close();
    down.close();
    await rpc('stop', { sessionId: session.sessionId });
  }
}

try {
  for (const mode of ['short', 'long', 'disconnect', 'complete']) {
    console.log('Checking fragmented input', mode);
    await check(mode);
  }
  await checkCloseDeadline('unsupported');
  await checkCloseDeadline(undefined);
  await checkOutputGenerations();
  console.log('Three midpoint generations, reconfiguration, ACK, header-only, timestamps and IDR passed.');
  console.log('Split header, fragmented pixels, exact length, FIN, disconnect and restart passed.');
} finally {
  host.stdin.end();
  await closed;
}
