import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { on, once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { nativeFixture } from './native-host-fixture.mjs';

const [hostFile, qhdFile, uhdFile] = process.argv.slice(2);
assert.ok(hostFile && Boolean(qhdFile) === Boolean(uhdFile),
  'Usage: node tools/check-worker-session.mjs HOST.exe [1440p.nv12 2160p.nv12]');
const run = promisify(execFile);
const { host, closed, rpc, socket } = await nativeFixture({}, resolve(hostFile));
const event = (target, name) => once(target, name, { signal: AbortSignal.timeout(20000) });
let up, down, acks, outputs, session, tick, group;
let relaySocket, longestWriteMs = 0;
const slotTrace = [];

async function openRelayedDownlink() {
  const relay = createServer(client => {
    const upstream = createConnection(session.outputPort, '127.0.0.1');
    relaySocket = upstream;
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    client.pipe(upstream).pipe(client);
    relay.close();
  });
  relay.listen(0, '127.0.0.1');
  await event(relay, 'listening');
  try {
    down = socket(relay.address().port, 'output', session.outputTicket);
    await event(down, 'open');
  } finally {
    if (relay.listening) relay.close();
  }
}

async function connect(width, height, relayDownlink = false) {
  const deadline = performance.now() + 10000;
  while (true) {
    session = await rpc('start', { width, height });
    if (!session.busy) break;
    assert.ok(performance.now() < deadline, 'Host did not clean up the disconnected session');
    await sleep(50);
  }
  assert.equal(session.error, undefined);
  up = socket(session.port, 'frames', session.directTicket);
  await event(up, 'open');
  if (relayDownlink) {
    await openRelayedDownlink();
  } else {
    down = socket(session.outputPort, 'output', session.outputTicket);
    await event(down, 'open');
  }
  acks = on(up, 'message', { signal: AbortSignal.timeout(70000) });
  outputs = on(down, 'message', { signal: AbortSignal.timeout(70000) });
  group = 0;
}

async function nextOutput() {
  while (true) {
    const { value: [{ data }] } = await outputs.next();
    if (typeof data !== 'string') return data;
    const info = JSON.parse(data);
    if (!info.sendTrace) return info;
    assert.equal(info.sendTrace.length, 12);
    assert.equal(info.ingress.length, 12);
    for (const row of info.sendTrace) slotTrace.push(row[10]);
    longestWriteMs = Math.max(longestWriteMs, ...info.sendTrace.map(row => row[1]));
  }
}

function sendConfig(width, height, generation) {
  up.send(JSON.stringify({ type: 'configure', output: 'midpoint-v1', width, height, generation }));
}

async function receiveConfig(width, height, generation) {
  const info = await nextOutput();
  assert.equal(info.generation, generation, JSON.stringify(info));
  assert.equal(info.width, width);
  assert.equal(info.height, height);
  assert.ok(info.annexB && !info.init && info.pixelFormat === 'hevc-midpoint-v1');
  tick = 0;
}

async function configure(width, height, generation) {
  sendConfig(width, height, generation);
  await receiveConfig(width, height, generation);
}

function sendPicture(width, height, flags, pts, pixels) {
  const rgba = (flags & 2) === 0;
  const packet = Buffer.alloc(12 + width * height * (rgba ? 4 : 1.5), 128);
  packet.writeUInt32LE(flags);
  packet.writeDoubleLE(pts, 4);
  if (pixels) assert.equal(pixels.copy(packet, 12), packet.length - 12);
  up.send(packet);
}

async function receiveAck(pts) {
  const { value: [{ data }] } = await acks.next();
  assert.equal(JSON.parse(data).accepted, pts);
}

async function receivePicture(pts, count) {
  await receiveAck(pts);
  const data = new DataView(await nextOutput());
  assert.equal(data.byteLength === 56, count === 1);
  assert.equal(data.getUint32(32, true), count - 1);
  assert.equal(data.getUint32(48, true), tick);
  assert.equal(data.getUint32(52, true), 1500);
  if (qhdFile) assert.equal(data.getUint32(28, true), ++group);
  tick += count * data.getUint32(52, true);
  return data;
}

async function picture(width, height, flags, pts, count) {
  sendPicture(width, height, flags, pts);
  await receivePicture(pts, count);
}

async function disconnect(source) {
  const disconnected = Promise.all([event(up, 'close'), event(down, 'close')]);
  source.close();
  await disconnected;
  await acks.return();
  await outputs.return();
}

async function checkSyntheticSession() {
  await connect(1024, 576);
  await configure(1024, 576, 1);
  await picture(1024, 576, 3, 0, 1);
  await picture(1024, 576, 2, 1 / 30, 2);
  await picture(1024, 576, 3, 4, 1);
  await picture(1024, 576, 2, 4 + 1 / 30, 2);
  // The next header can arrive before the resize finishes. It belongs to the new mapping.
  sendConfig(800, 450, 2);
  sendPicture(800, 450, 1, 0);
  await receiveConfig(800, 450, 2);
  await receivePicture(0, 1);
  await picture(800, 450, 0, 1 / 30, 2);
  await picture(800, 450, 2, 2 / 30, 2);
  // Reuse a profiled packet for a header-only reply with profiling disabled.
  up.send(JSON.stringify({ type: 'profile', enabled: true }));
  sendPicture(800, 450, 2, 3 / 30);
  const profiled = await receivePicture(3 / 30, 2);
  assert.ok(profiled.getUint32(28, true) && profiled.getFloat64(12, true));
  up.send(JSON.stringify({ type: 'profile', enabled: false }));
  sendPicture(800, 450, 3, 4 / 30);
  const reset = await receivePicture(4 / 30, 1);
  assert.equal(reset.getUint32(28, true), 0);
  assert.equal(reset.getFloat64(12, true), 0);
  await disconnect(up);
  await connect(800, 450);
  await configure(800, 450, 1);
  await picture(800, 450, 3, 0, 1);
  await picture(800, 450, 0, 1 / 30, 2);
  await picture(800, 450, 2, 2 / 30, 2);
  if (process.env.WEBVFG_CHECK_IDLE_VIEW === '1') {
    // This slot stride is not a multiple of the Windows view allocation granularity.
    up.send(JSON.stringify({ type: 'profile', enabled: true }));
    for (let cycle = 0; cycle < 4; cycle++) {
      const base = 3 + cycle * 16;
      for (let i = 0; i < 4; i++) sendPicture(800, 450, 2, (base + i) / 30);
      for (let i = 0; i < 4; i++) await receivePicture((base + i) / 30, 2);
      for (let i = 4; i < 16; i++) await picture(800, 450, 2, (base + i) / 30, 2);
    }
    const released = slotTrace.findIndex(row => row.buffers?.releasedViews > 0);
    assert.ok(released >= 0 && slotTrace.slice(released + 1).some(row => row.inputSlot === 1),
      'Expected the second input view to be released and mapped again');
    console.log('Second input view released and used again, release count', slotTrace.at(-1).buffers.releasedViews);
  }
  console.log('Worker session passed ordered NV12 and RGBA output, frame-pair reset, resize and reconnect.');
}

async function loadSample(file, width, height) {
  const sample = await readFile(file), size = width * height * 3 / 2;
  assert.ok(sample.length >= 8 * size && sample.length % size === 0);
  return { width, height, frame: index => sample.subarray(index * size, (index + 1) * size) };
}

async function workerPids() {
  const workerPath = join(dirname(resolve(hostFile)), 'vfg-frames.exe');
  const { stdout } = await run('pwsh.exe', ['-NoProfile', '-Command',
    'Get-Process | Where-Object Name -EQ vfg-frames | Where-Object Path -EQ $env:WEBVFG_TEST_WORKER_PATH | Select-Object -ExpandProperty Id'],
  { env: { ...process.env, WEBVFG_TEST_WORKER_PATH: workerPath }, windowsHide: true, timeout: 5000 });
  return stdout.trim().split(/\s+/).filter(Boolean).map(Number);
}

async function workerPid() {
  const pids = await workerPids();
  assert.equal(pids.length, 1, `Expected one Worker, found ${pids}`);
  return pids[0];
}

async function waitForWorkerExit() {
  const deadline = performance.now() + 7000;
  while ((await workerPids()).length) {
    assert.ok(performance.now() < deadline, 'Disconnected Worker did not exit');
    await sleep(50);
  }
}

async function checkSampleSession() {
  const qhd = await loadSample(qhdFile, 2560, 1440);
  const uhd = await loadSample(uhdFile, 3840, 2160);
  const start = async (sample, relayDownlink = false) => {
    await connect(sample.width, sample.height, relayDownlink);
    await configure(sample.width, sample.height, 1);
    up.send(JSON.stringify({ type: 'profile', enabled: true }));
  };
  const send = (sample, index, pts, reset = false) => {
    sendPicture(sample.width, sample.height, reset ? 3 : 2, pts, sample.frame(index));
  };
  const batch = async (sample, firstIndex, startPts, reset = true) => {
    for (let i = 0; i < 4; i++) send(sample, firstIndex + i, startPts + i / 30, reset && !i);
    for (let i = 0; i < 4; i++) await receivePicture(startPts + i / 30, reset && !i ? 1 : 2);
  };

  await start(qhd, true);
  const beforeResize = await workerPid();
  await batch(qhd, 0, 0);
  await batch(qhd, 4, 12);
  await batch(qhd, 0, 2);
  const lastOldPts = 2 + 4 / 30;
  send(qhd, 4, lastOldPts);
  sendConfig(uhd.width, uhd.height, 2);
  await receivePicture(lastOldPts, 2);
  await receiveConfig(uhd.width, uhd.height, 2);
  assert.notEqual(await workerPid(), beforeResize);
  longestWriteMs = 0;
  relaySocket.pause();
  try {
    for (let i = 0; i < 4; i++) send(uhd, i, i / 30, !i);
    await sleep(750);
  } finally {
    relaySocket.resume();
  }
  for (let i = 0; i < 4; i++) await receivePicture(i / 30, i ? 2 : 1);
  await batch(uhd, 4, 12);
  await batch(uhd, 0, 2);
  send(uhd, 4, lastOldPts);
  await receivePicture(lastOldPts, 2);
  assert.ok(longestWriteMs >= 200, 'Pausing the TCP relay did not stall a Host write');
  send(uhd, 5, lastOldPts + 1 / 30);
  await receiveAck(lastOldPts + 1 / 30);
  await disconnect(up);
  await waitForWorkerExit();

  await start(uhd);
  await batch(uhd, 0, 0);
  await configure(qhd.width, qhd.height, 2);
  await batch(qhd, 0, 0);
  send(qhd, 4, lastOldPts);
  await receiveAck(lastOldPts);
  await disconnect(down);
  await waitForWorkerExit();

  await start(qhd);
  await batch(qhd, 0, 0);
  console.log('1440p and 4K Worker session passed forward/backward seek, queued resize, paused TCP downlink, both single-socket disconnects and clean restart.');
}

try {
  if (qhdFile) await checkSampleSession();
  else await checkSyntheticSession();
  await rpc('stop', { sessionId: session.sessionId });
} finally {
  up?.close();
  down?.close();
  await acks?.return();
  await outputs?.return();
  host.stdin.end();
  await closed;
}
