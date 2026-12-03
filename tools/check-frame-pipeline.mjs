import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isSharedArrayBuffer } from 'node:util/types';
import vm from 'node:vm';
import { extensionContext } from './extension-i18n-fixture.mjs';

const script = await readFile(new URL('../chrome-extension/frame-player.js', import.meta.url), 'utf8');
const flush = () => new Promise(setImmediate);
const direct = { port: 14200, ticket: 'direct-ticket', outputPort: 14201, outputTicket: 'output-ticket' };
const connection = { sessionId: 'session', direct, limits: { longSide: 1920, shortSide: 1080, frameRate: 60 } };
const probe = { port: 14200, ticket: 'permission-ticket', proof: 'permission-proof' };

function fixture(permission = 'granted', { width = 4, height = 4, fps = 60, secure = true, policyAllowed = true, locale } = {}) {
  const sockets = [], requests = [], copies = [], copyTargets = [];
  const timers = new Map();
  let now = 0, nextTimer = 0;
  const document = new EventTarget();
  document.visibilityState = 'visible';
  document.documentElement = { dataset: {} };
  document.featurePolicy = { features: () => ['loopback-network'], allowsFeature: () => policyAllowed };
  class Video extends EventTarget {
    callbacks = new Set();
    dataset = {};
    style = { setProperty() {} };
    requestVideoFrameCallback(callback) { this.callbacks.add(callback); return callback; }
    cancelVideoFrameCallback(callback) { this.callbacks.delete(callback); }
    getRootNode() { return document; }
    getVideoPlaybackQuality() { return {}; }
    before() {}
    pause() {}
    load() {}
    setAttribute() {}
    removeAttribute() {}
    remove() {}
  }
  document.createElement = tag => {
    assert.equal(tag, 'video');
    return new Video();
  };
  class Socket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    sent = [];
    readyState = Socket.CONNECTING;
    bufferedAmount = 0;
    constructor(url) { this.url = url; sockets.push(this); }
    close() { this.readyState = Socket.CLOSED; }
    open() { this.readyState = Socket.OPEN; this.onopen?.(); }
    send(data) { this.sent.push(typeof data === 'string' ? data : data.slice(0)); }
    receive(data) { this.onmessage?.({ data: data instanceof ArrayBuffer ? data : JSON.stringify(data) }); }
  }
  const video = Object.assign(new Video(), { videoWidth: width, videoHeight: height, readyState: 2, playbackRate: 1 });
  const context = {
    ArrayBuffer, AbortController, AbortSignal, atob, document, WebSocket: Socket, window: new EventTarget(), isSecureContext: secure,
    fetch: (url, options) => new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })),
    URL: class extends URL { static createObjectURL() { return 'blob:test'; } static revokeObjectURL() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    MediaSource: class extends EventTarget { static isTypeSupported() { return true; } },
    VideoFrame: class {
      format = 'NV12';
      colorSpace = { transfer: 'bt709', primaries: 'bt709', matrix: 'bt709', fullRange: false };
      visibleRect = { x: 0, y: 0, width, height };
      copyTo(destination) {
        copyTargets.push(destination);
        return new Promise((resolve, reject) => copies.push(error => error ? reject(error) : resolve()));
      }
      clone() { return new this.constructor(); }
      close() {}
    },
    location: { hostname: 'video.example' }, performance: { timeOrigin: 1000, now: () => now },
    navigator: { permissions: { query: async ({ name }) => {
      assert.equal(name, 'loopback-network');
      if (permission === 'unavailable') throw new TypeError('Unsupported permission');
      return Object.assign(new EventTarget(), { state: await permission });
    } } },
    setTimeout(callback, delay) { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); }, requestAnimationFrame() {},
    chrome: { runtime: { onMessage: { addListener() {} } } },
  };
  vm.runInContext(script.replace('  chrome.runtime.onMessage.addListener',
    '  globalThis.pipeline = { frameStream, loopbackState, requestLoopback, verifyLoopback, sourceCadence, start, hevcSyncSamples };\n  chrome.runtime.onMessage.addListener'), extensionContext(context, locale));
  return { ...context.pipeline, sockets, requests, copies, copyTargets, video, document,
    advance: ms => { now += ms; },
    timeout() {
      const [id, { callback }] = [...timers].sort(([, a], [, b]) => a.delay - b.delay)[0];
      timers.delete(id);
      callback();
    },
    frame(index) {
      now = index * 1000 / fps;
      const callbacks = [...video.callbacks];
      video.callbacks.clear();
      for (const callback of callbacks) callback(now, { mediaTime: index / fps, presentedFrames: index + 1 });
    },
  };
}

const fast = fixture();
const fragment = new Uint8Array(64);
const trun = new DataView(fragment.buffer);
for (const [offset, size, name] of [[0, 60, 'moof'], [8, 52, 'traf'], [16, 44, 'trun']]) {
  trun.setUint32(offset, size);
  fragment.set(Buffer.from(name), offset + 4);
}
trun.setUint32(24, 0x701);
trun.setUint32(28, 2);
trun.setUint32(44, 0x01010000);
trun.setUint32(56, 0x02000000);
assert.equal(fast.hevcSyncSamples(fragment, 2), 2);
assert.equal(fast.hevcSyncSamples(fragment.subarray(0, 54), 2), 0);

for (const [permission, expected] of [['prompt', 'prompt'], ['denied', 'denied'], ['unavailable', 'unsupported']]) {
  const page = fixture(permission);
  assert.equal(await page.loopbackState(), expected);
  assert.equal(page.sockets.length, 0);
}
assert.equal(await fixture('granted', { secure: false }).loopbackState(), 'insecure');
assert.equal(await fixture('granted', { policyAllowed: false }).loopbackState(), 'policy-blocked');
assert.equal(await fast.loopbackState(), 'granted');
for (const permission of ['denied', 'granted']) {
  const page = fixture(permission);
  assert.equal(await page.requestLoopback(probe), permission);
  assert.equal(page.requests.length, 0);
}
const permissionPrompt = fixture('prompt');
const requesting = permissionPrompt.requestLoopback(probe);
await flush();
const [request] = permissionPrompt.requests;
assert.equal(request.url, 'http://127.0.0.1:14200/permission?ticket=permission-ticket');
assert.equal(request.options.method, 'HEAD');
assert.equal(request.options.credentials, 'omit');
assert.equal(request.options.targetAddressSpace, 'loopback');
request.resolve(new Response(null, { status: 204, headers: { 'X-Web-VFG-Probe': probe.proof } }));
assert.equal(await requesting, 'reachable');
assert.equal(permissionPrompt.sockets.length, 0);
assert.equal(request.options.signal.aborted, true);
const wrongProof = fixture('prompt');
const checkingProof = wrongProof.requestLoopback(probe);
await flush();
wrongProof.requests[0].resolve(new Response(null, { status: 204, headers: { 'X-Web-VFG-Probe': 'wrong-proof' } }));
assert.equal(await checkingProof, 'unexpected-response');
const dismissedPrompt = fixture('prompt');
const dismissing = dismissedPrompt.requestLoopback(probe);
await flush();
dismissedPrompt.timeout();
assert.equal(await dismissing, 'timed-out');
assert.equal(dismissedPrompt.requests[0].options.signal.aborted, true);
const backgroundPage = fixture('prompt');
backgroundPage.document.visibilityState = 'hidden';
assert.equal(await backgroundPage.requestLoopback(probe), 'background');
assert.equal(backgroundPage.requests.length, 0);
for (const permission of ['prompt', 'denied']) {
  const page = fixture(permission);
  assert.equal(await page.verifyLoopback(probe), permission);
  assert.equal(page.requests.length, 0);
}
const failedOutput = fixture();
const verifyingOutput = failedOutput.verifyLoopback({ ...probe, port: direct.outputPort });
await flush();
const [outputProbe] = failedOutput.requests;
assert.equal(outputProbe.url, 'http://127.0.0.1:14201/permission?ticket=permission-ticket');
assert.equal(outputProbe.options.method, 'HEAD');
outputProbe.resolve(new Response(null, { status: 204, headers: { 'X-Web-VFG-Probe': probe.proof } }));
assert.equal(await verifyingOutput, 'reachable');
assert.equal(failedOutput.sockets.length, 0);
assert.throws(() => fast.frameStream({ direct: { port: 14200, ticket: 'old-host' } }), /缺少双 WebSocket/);

const stream = fast.frameStream(connection);
let received;
stream.onmessage = event => { received = event; };
const streamConnected = stream.connect();
const [uplink] = fast.sockets;
assert.equal(uplink.url, 'ws://127.0.0.1:14200/frames?ticket=direct-ticket');
assert.equal(fast.sockets.length, 1);
uplink.open();
const [, downlink] = fast.sockets;
assert.equal(downlink.url, 'ws://127.0.0.1:14201/output?ticket=output-ticket');
assert.equal(stream.readyState, 0);
downlink.open();
await streamConnected;
stream.send(new ArrayBuffer(24));
const reply = new ArrayBuffer(56);
downlink.receive(reply);
assert.equal(received.data, reply);
assert.equal(uplink.sent.length, 1);
assert.equal(stream.transport, 'direct');
stream.close();
assert.ok(fast.sockets.every(socket => socket.readyState === 3));

function startPage(page, limits = connection.limits) {
  page.sourceCadence(page.video);
  for (let index = 0; index < 10; index++) page.frame(index);
  const session = page.start(page.video, { ...connection, limits });
  return { session, connected: session.connect() };
}
function configurePage(page) {
  const [upload] = page.sockets;
  upload.open();
  const [, output] = page.sockets;
  output.open();
  const { width, height, generation } = JSON.parse(upload.sent[0]);
  output.receive({ inputWidth: width, inputHeight: height, generation, pixelFormat: 'hevc-lossless', asyncUplink: true, init: '' });
  return { upload, output };
}
function uploaded(socket) {
  return socket.sent.filter(packet => packet instanceof ArrayBuffer);
}
const timestamp = packet => new DataView(packet).getFloat64(4, true);

for (const [stage, fail, expected] of [
  ['upload', socket => socket.onerror(), /源帧上传 WebSocket 握手失败（127\.0\.0\.1:14200），已保留原视频/],
  ['upload', (_socket, page) => page.timeout(), /源帧上传 WebSocket 握手超时（127\.0\.0\.1:14200），已保留原视频/],
  ['output', socket => socket.onerror(), /HEVC 回传 WebSocket 握手失败（127\.0\.0\.1:14201），已保留原视频/],
  ['output', (_socket, page) => page.timeout(), /HEVC 回传 WebSocket 握手超时（127\.0\.0\.1:14201），已保留原视频/],
  ['output', socket => socket.onclose({ code: 1006 }), /HEVC 回传 WebSocket 握手期间连接关闭，关闭码 1006/],
]) {
  const page = fixture();
  const { connected } = startPage(page);
  const rejected = assert.rejects(connected, error => {
    assert.match(error.message, expected);
    assert.equal(error.handshake.stage, stage);
    assert.doesNotMatch(error.handshake.summary, /已保留原视频/);
    return true;
  });
  if (stage === 'output') page.sockets[0].open();
  fail(page.sockets.at(-1), page);
  await rejected;
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
  assert.match(page.document.documentElement.dataset.webVfgLastStatus, expected);
}

for (const [locale, errorCode, expected] of [
  ['zh-CN', 'invalid_frame', /无法读取源帧.*已保留原视频/],
  ['en-US', 'initialization_failed', /could not initialize NVIDIA interpolation.*original video keeps playing/],
  ['fr-FR', 'worker_timeout', /frame worker timed out.*original video keeps playing/],
  ['en-US', 'future_code', /native host encountered an error.*original video keeps playing/],
  ['zh-CN', undefined, /本机后台发生错误.*已保留原视频/],
]) {
  const page = fixture('granted', { locale });
  const { connected } = startPage(page);
  const { output } = configurePage(page);
  await connected;
  output.receive({ errorCode, error: 'Private Host diagnostic for the log' });
  const status = page.document.documentElement.dataset.webVfgLastStatus;
  assert.match(status, expected);
  assert.doesNotMatch(status, /Private Host diagnostic|future_code/);
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
}

const page = fixture();
const { connected } = startPage(page);
const { upload, output } = configurePage(page);
await connected;
page.frame(10);
page.frame(11);
const [first, second] = page.copyTargets;
assert.ok(isSharedArrayBuffer(first.buffer) && isSharedArrayBuffer(second.buffer));
assert.notEqual(first.buffer, second.buffer);
first.fill(0xa5);
second.fill(0x5a);
page.copies[1]();
await flush();
assert.equal(uploaded(upload).length, 0);
page.copies[0]();
await flush();
assert.deepEqual(uploaded(upload).map(packet => Math.round(timestamp(packet) * 60)), [10, 11]);
assert.deepEqual([...new Uint8Array(uploaded(upload)[0], 12)], Array(24).fill(0xa5));
assert.deepEqual([...new Uint8Array(uploaded(upload)[1], 12)], Array(24).fill(0x5a));

page.frame(12);
page.video.dispatchEvent(new Event('seeking'));
page.copies[2]();
await flush();
assert.equal(uploaded(upload).length, 2);
for (const packet of uploaded(upload)) upload.receive({ accepted: timestamp(packet) });
for (let index = 13; index < 23; index++) page.frame(index);
page.copies[3](new TypeError('Shared destination unavailable'));
await flush();
assert.ok(!isSharedArrayBuffer(page.copyTargets[4].buffer));
page.copyTargets[4].fill(0x7f);
page.copies[4]();
await flush();
assert.deepEqual([...new Uint8Array(uploaded(upload)[2], 12)], Array(24).fill(0x7f));
output.onclose({ code: 1006 });
assert.ok(page.sockets.every(socket => socket.readyState === 3));
const { counters } = JSON.parse(page.document.documentElement.dataset.webVfgLastReport);
assert.equal(counters.asyncNv12Readbacks, 2);
assert.equal(counters.asyncNv12Fallbacks, 1);
const qhd = fixture('granted', { width: 2560, height: 1440, fps: 30 });
qhd.sourceCadence(qhd.video);
const { session: qhdSession, connected: qhdConnected } = startPage(qhd, { longSide: 2560, shortSide: 1440, frameRate: 60 });
const { upload: qhdSocket } = configurePage(qhd);
await qhdConnected;
qhd.frame(10);
assert.equal(qhd.copies.length, 1);
qhd.copies[0]();
await flush();
qhdSocket.bufferedAmount = 1024 * 1024;
qhd.frame(11);
assert.equal(qhd.copies.length, 1);
qhd.advance(1);
qhd.timeout();
assert.equal(qhd.copies.length, 1);
qhdSocket.bufferedAmount = 0;
qhd.advance(1);
qhd.timeout();
assert.equal(qhd.copies.length, 2);
qhd.copies[1]();
await flush();
qhdSocket.receive({ accepted: 10 / 30 });
qhdSocket.receive({ accepted: 11 / 30 });
qhdSocket.bufferedAmount = 1024 * 1024;
qhd.frame(12);
qhd.advance(6);
qhd.timeout();
assert.equal(qhd.copies.length, 3);
qhd.copies[2]();
await flush();
qhd.frame(13);
qhd.video.dispatchEvent(new Event('seeking'));
qhdSocket.receive({ accepted: 12 / 30 });
assert.equal(qhd.copies.length, 3);
qhdSession.stop();
const qhdCounters = JSON.parse(qhd.document.documentElement.dataset.webVfgLastReport).counters;
assert.equal(qhdCounters.uplinkReadbackWaits, 3);
assert.equal(qhdCounters.queueDrops, 0);

console.log('Dual WebSocket handshake, loopback gating, ordered NV12 readback, seek, and shutdown passed.');
