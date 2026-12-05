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

function fixture(permission = 'granted', { width = 4, height = 4, fps = 60, secure = true, policyAllowed = true,
  locale, slowMse = false } = {}) {
  const sockets = [], requests = [], copies = [], copyTargets = [];
  const timers = new Map();
  let now = 0, nextTimer = 0, animation, outputVideo, panel, sourceBuffer;
  const document = new EventTarget();
  document.visibilityState = 'visible';
  document.documentElement = { dataset: {} };
  document.defaultView = { innerWidth: 1920, innerHeight: 1080 };
  document.featurePolicy = { features: () => ['loopback-network'], allowsFeature: () => policyAllowed };
  const style = () => new Map();
  class Video extends EventTarget {
    callbacks = new Set();
    dataset = {};
    styles = style();
    style = { setProperty: (name, value) => this.styles.set(name, value), removeProperty: name => this.styles.delete(name),
      getPropertyValue: name => this.styles.get(name) ?? '', getPropertyPriority: () => '' };
    isConnected = true;
    ownerDocument = document;
    currentTime = 0;
    checkVisibility() { return true; }
    getBoundingClientRect() {
      const left = parseFloat(this.styles.get('left')) || 0;
      const top = parseFloat(this.styles.get('top')) || 0;
      const width = parseFloat(this.styles.get('width')) || 640;
      const height = parseFloat(this.styles.get('height')) || 360;
      return { left, top, right: left + width, bottom: top + height, width, height };
    }
    requestVideoFrameCallback(callback) { this.callbacks.add(callback); return callback; }
    cancelVideoFrameCallback(callback) { this.callbacks.delete(callback); }
    getRootNode() { return document; }
    droppedVideoFrames = 0;
    getVideoPlaybackQuality() { return { droppedVideoFrames: this.droppedVideoFrames }; }
    before(node) { node.nextElementSibling = this; }
    pause() {}
    load() {}
    setAttribute() {}
    removeAttribute() {}
    remove() {}
  }
  document.createElement = tag => {
    if (tag === 'video') return outputVideo = new Video();
    assert.equal(tag, 'div');
    const styles = style();
    const children = [];
    let text = '';
    const node = { dataset: {}, styles, children, style: { setProperty: (name, value) => styles.set(name, value) },
      set textContent(value) { children.length = 0; text = value; },
      get textContent() { return children.length ? children.map(child => child.textContent).join('\n') : text; },
      get innerText() { return styles.get('display') === 'none' ? '' :
        children.length ? children.map(child => child.innerText).filter(Boolean).join('\n') : text; },
      append(child) { children.push(child); },
      setAttribute() {}, removeAttribute() {}, remove() { panel = undefined; } };
    panel ??= node;
    return node;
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
  const videos = [];
  function addVideo(videoWidth = width, videoHeight = height) {
    const video = Object.assign(new Video(), { videoWidth, videoHeight, readyState: 2, playbackRate: 1 });
    videos.push(video);
    return video;
  }
  const video = addVideo();
  document.querySelectorAll = () => videos.filter(element => element.isConnected);
  class Buffer extends EventTarget {
    buffered = { length: 0 };
    appended = [];
    appendBuffer(bytes) {
      assert.ok(!this.updating);
      this.appended.push(bytes.at(-1));
      this.updating = true;
      if (!slowMse) queueMicrotask(() => this.finish());
    }
    finish() {
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    }
  }
  function present(element, metadata) {
    const callbacks = [...element.callbacks];
    element.callbacks.clear();
    for (const callback of callbacks) callback(now, metadata);
  }
  const window = new EventTarget();
  const context = {
    ArrayBuffer, AbortController, AbortSignal, atob, document, WebSocket: Socket, window, isSecureContext: secure,
    fetch: (url, options) => new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })),
    URL: class extends URL {
      static createObjectURL(source) { queueMicrotask(() => source.dispatchEvent(new Event('sourceopen'))); return 'blob:test'; }
      static revokeObjectURL() {}
    },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    MediaSource: class extends EventTarget {
      static isTypeSupported() { return true; }
      addSourceBuffer() { return sourceBuffer = new Buffer(); }
    },
    getComputedStyle: () => ({ objectFit: 'contain', position: 'relative' }),
    HTMLMediaElement: { HAVE_CURRENT_DATA: 2 }, HTMLVideoElement: Video,
    VideoFrame: class {
      format = 'NV12';
      colorSpace = { transfer: 'bt709', primaries: 'bt709', matrix: 'bt709', fullRange: false };
      constructor(element) {
        this.visibleRect = { x: 0, y: 0, width: element.videoWidth, height: element.videoHeight };
      }
      copyTo(destination) {
        copyTargets.push(destination);
        return new Promise((resolve, reject) => copies.push(error => error ? reject(error) : resolve()));
      }
      close() {}
    },
    location: { hostname: 'video.example' }, performance: { timeOrigin: 1000, now: () => now },
    navigator: { permissions: { query: async ({ name }) => {
      assert.equal(name, 'loopback-network');
      if (permission === 'unavailable') throw new TypeError('Unsupported permission');
      return Object.assign(new EventTarget(), { state: await permission });
    } } },
    setTimeout(callback, delay) { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); }, requestAnimationFrame(callback) { animation = callback; return 1; },
    cancelAnimationFrame() { animation = undefined; },
    chrome: { runtime: { onMessage: { addListener() {} } } },
  };
  vm.runInContext(script.replace('  chrome.runtime.onMessage.addListener',
    '  globalThis.pipeline = { frameStream, loopbackState, requestLoopback, verifyLoopback, sourceCadence, start, hevcSyncSamples, mseOutput };\n  chrome.runtime.onMessage.addListener'), extensionContext(context, locale));
  return { ...context.pipeline, sockets, requests, copies, copyTargets, video, addVideo, document, window,
    get panel() { return panel; },
    get outputVideo() { return outputVideo; },
    get sourceBuffer() { return sourceBuffer; },
    render(at = now) { now = at; animation?.(now); },
    presentOutput(tick, at) {
      now = at;
      present(outputVideo, { mediaTime: tick / 90000, expectedDisplayTime: now, processingDuration: 0 });
    },
    advance: ms => { now += ms; },
    timeout() {
      const [id, { callback }] = [...timers].sort(([, a], [, b]) => a.delay - b.delay)[0];
      timers.delete(id);
      callback();
    },
    frame(index, element = video, at = index * 1000 / fps) {
      now = at;
      present(element, { mediaTime: index / fps, presentedFrames: index + 1 });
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

function startPage(page, limits = connection.limits, statsMode) {
  page.sourceCadence(page.video);
  for (let index = 0; index < 10; index++) page.frame(index);
  const session = page.start(page.video, { ...connection, limits, statsMode });
  return { session, connected: session.connect() };
}
function configurePage(page) {
  const [upload] = page.sockets;
  upload.open();
  const [, output] = page.sockets;
  output.open();
  replyConfiguration(upload, output);
  return { upload, output };
}
function replyConfiguration(upload, output) {
  const { width, height, generation } = JSON.parse(upload.sent.findLast(packet => typeof packet === 'string'));
  output.receive({ inputWidth: width, inputHeight: height, generation, pixelFormat: 'hevc-lossless', asyncUplink: true, init: '', returnDiagnostics: true });
}
function uploaded(socket) {
  return socket.sent.filter(packet => packet instanceof ArrayBuffer);
}
const timestamp = packet => new DataView(packet).getFloat64(4, true);
function fragmentFor(packet, tick, marker) {
  const fragment = new ArrayBuffer(57);
  const header = new DataView(fragment);
  header.setUint32(32, new DataView(packet).getUint32(0, true) & 1 ? 1 : 2, true);
  header.setUint32(48, tick, true);
  header.setUint32(52, 1500, true);
  header.setUint8(56, marker);
  return fragment;
}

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

{
  const fourK = fixture('granted', { width: 3840, height: 2160, fps: 30 });
  const { connected } = startPage(fourK, { longSide: 3840, shortSide: 2160, frameRate: 60 });
  const { upload, output } = configurePage(fourK);
  await connected;
  const backlog = 1024 * 1024;
  const hardBacklog = 2 * backlog;
  upload.bufferedAmount = hardBacklog;
  fourK.frame(10);
  fourK.frame(11);
  fourK.copyTargets[0].fill(0x5a);
  fourK.copies[1]();
  await flush();
  fourK.copies[0]();
  await flush();
  assert.equal(uploaded(upload).length, 0);
  fourK.advance(9);
  fourK.timeout();
  assert.equal(uploaded(upload).length, 0);
  upload.bufferedAmount = 0;
  fourK.advance(1);
  fourK.timeout();
  assert.deepEqual(uploaded(upload).map(timestamp), [10 / 30, 11 / 30]);
  assert.ok(new Uint8Array(uploaded(upload)[0], 12).every(byte => byte === 0x5a));
  for (const packet of uploaded(upload)) upload.receive({ accepted: timestamp(packet) });

  // Changing watermarks keeps the budget anchored to the first wait.
  upload.bufferedAmount = hardBacklog;
  fourK.frame(12);
  fourK.copies[2]();
  await flush();
  upload.bufferedAmount = backlog;
  fourK.advance(9);
  fourK.timeout();
  assert.equal(uploaded(upload).length, 3);

  fourK.frame(13);
  fourK.copies[3]();
  await flush();
  fourK.video.dispatchEvent(new Event('seeking'));
  upload.receive({ accepted: 12 / 30 });
  assert.equal(uploaded(upload).length, 3);

  for (let index = 14; index < 24; ++index) fourK.frame(index);
  fourK.copies[4]();
  await flush();
  fourK.video.videoWidth = 1920;
  fourK.video.videoHeight = 1080;
  fourK.timeout();
  replyConfiguration(upload, output);
  fourK.frame(24);
  fourK.copies[5]();
  await flush();
  assert.deepEqual(uploaded(upload).map(timestamp), [10 / 30, 11 / 30, 12 / 30, 24 / 30]);
  assert.equal(uploaded(upload).at(-1).byteLength, 12 + 1920 * 1080 * 1.5);

  fourK.video.videoWidth = 3840;
  fourK.video.videoHeight = 2160;
  fourK.frame(25);
  replyConfiguration(upload, output);
  upload.bufferedAmount = hardBacklog;
  fourK.frame(26);
  fourK.advance(80);
  fourK.copies[6]();
  await flush();
  fourK.advance(11);
  fourK.timeout();
  assert.equal(uploaded(upload).length, 4);
  fourK.frame(30);
  upload.bufferedAmount = backlog;
  fourK.copies[7]();
  await flush();
  assert.equal(fourK.copyTargets[7].buffer, fourK.copyTargets[6].buffer);
  upload.bufferedAmount = hardBacklog;
  fourK.advance(15);
  fourK.timeout();
  assert.equal(uploaded(upload).length, 4);
  fourK.advance(1);
  fourK.timeout();
  assert.equal(timestamp(uploaded(upload).at(-1)), 30 / 30);
  fourK.frame(31);
  fourK.copies[8]();
  await flush();
  output.onclose({ code: 1006 });
  assert.equal(uploaded(upload).length, 5);
  assert.ok(fourK.sockets.every(socket => socket.readyState === 3));
  assert.equal(JSON.parse(fourK.document.documentElement.dataset.webVfgLastReport).counters.expiredDrops, 1);
}

const slow = fixture('granted', { fps: 30, slowMse: true });
const slowSession = startPage(slow);
const slowSockets = configurePage(slow);
await slowSession.connected;
await flush();
const stalledBuffer = slow.sourceBuffer;
stalledBuffer.finish();
for (let index = 10; index < 20; index++) {
  slow.frame(index);
  slow.copyTargets.at(-1).fill(index);
  slow.copies.at(-1)();
  await flush();
  const packet = uploaded(slowSockets.upload).at(-1);
  if (Math.round(timestamp(packet) * 30) === index) {
    slowSockets.upload.receive({ accepted: timestamp(packet) });
    slowSockets.output.receive(fragmentFor(packet, index * 3000, index));
  }
}
assert.equal(uploaded(slowSockets.upload).length, 8);
assert.deepEqual(stalledBuffer.appended, [undefined, 10]);
stalledBuffer.finish();
assert.equal(Math.round(timestamp(uploaded(slowSockets.upload).at(-1)) * 30), 19);
assert.deepEqual([...new Uint8Array(uploaded(slowSockets.upload).at(-1), 12)], Array(24).fill(19));
assert.equal(new DataView(uploaded(slowSockets.upload).at(-1)).getUint32(0, true) & 1, 1);
slow.video.dispatchEvent(new Event('seeking'));
slowSockets.upload.receive({ accepted: 19 / 30 });
slowSockets.output.receive(fragmentFor(uploaded(slowSockets.upload).at(-1), 19 * 3000, 19));
stalledBuffer.finish();
assert.deepEqual(stalledBuffer.appended, [undefined, 10, 11]);

for (let index = 20; index < 30; index++) slow.frame(index);
assert.equal(slow.copies.length, 11);
const obsoleteCopy = slow.copies.at(-1);
slow.video.videoWidth = 6;
slow.frame(30);
replyConfiguration(slowSockets.upload, slowSockets.output);
await flush();
const replacementBuffer = slow.sourceBuffer;
assert.notEqual(replacementBuffer, stalledBuffer);
obsoleteCopy();
await flush();
assert.equal(uploaded(slowSockets.upload).length, 9);
slow.frame(31);
slow.copies.at(-1)();
await flush();
const resizedPacket = uploaded(slowSockets.upload).at(-1);
assert.equal(resizedPacket.byteLength, 12 + 6 * 4 * 1.5);
slowSockets.upload.receive({ accepted: 31 / 30 });
slowSockets.output.receive(fragmentFor(resizedPacket, 0, 31));
slowSockets.output.onclose({ code: 1006 });
replacementBuffer.finish();
assert.deepEqual(replacementBuffer.appended, [undefined]);
assert.ok(slow.sockets.every(socket => socket.readyState === 3));

{
  const page = fixture('granted', { fps: 30, slowMse: true });
  const { connected } = startPage(page);
  const { upload, output } = configurePage(page);
  await connected;
  await flush();
  const buffer = page.sourceBuffer;
  const player = page.outputVideo;
  player.paused = true;
  player.play = async () => { player.paused = false; };
  player.pause = () => { player.paused = true; };
  buffer.finish();

  function finishThrough(tick) {
    buffer.buffered = { length: 1, start: () => 0, end: () => tick / 90000 };
    buffer.finish();
  }
  async function capture(index, video, at) {
    const sent = uploaded(upload).length;
    page.frame(index, video, at);
    page.copies.at(-1)();
    await flush();
    assert.equal(uploaded(upload).length, sent + 1);
    return uploaded(upload).at(-1);
  }
  function reply(packet, tick, marker) {
    upload.receive({ accepted: timestamp(packet) });
    output.receive(fragmentFor(packet, tick, marker));
  }

  reply(await capture(10), 0, 10);
  finishThrough(1500);
  reply(await capture(11), 1500, 11);
  finishThrough(4500);
  page.render(370);
  page.presentOutput(3000, 371);
  assert.ok('webVfgHidden' in page.video.dataset);
  reply(await capture(12), 4500, 12);
  reply(await capture(13), 7500, 13);
  const latePacket = await capture(14);

  page.video.isConnected = false;
  const replacement = page.addVideo();
  page.render(520);
  assert.ok(!('webVfgHidden' in page.video.dataset));
  assert.equal(player.paused, true);
  for (let index = 0; index < 10; index++) page.frame(index, replacement, 530 + index * 1000 / 30);
  page.render(1100);
  assert.equal(player.nextElementSibling, replacement);
  assert.equal(upload.sent.filter(packet => typeof packet === 'string').length, 1);
  assert.equal(page.sourceBuffer, buffer);
  assert.deepEqual(page.sockets, [upload, output]);

  page.render(1101);
  const first = await capture(10, replacement, 1101);
  assert.ok(timestamp(first) < timestamp(latePacket));
  assert.equal(new DataView(first).getUint32(0, true) & 1, 1);
  reply(latePacket, 10500, 14);
  reply(first, 13500, 20);
  finishThrough(7500);
  assert.deepEqual(buffer.appended, [undefined, 10, 11, 12, 20]);
  finishThrough(15000);
  reply(await capture(11, replacement, 1134), 15000, 21);
  finishThrough(18000);
  assert.equal(player.currentTime, 13500 / 90000);
  page.presentOutput(6000, 1135);
  assert.ok(!('webVfgHidden' in replacement.dataset));
  page.presentOutput(15000, 1136);
  assert.ok('webVfgHidden' in replacement.dataset);

  const sourceRect = replacement.getBoundingClientRect.bind(replacement);
  const overlayRect = player.getBoundingClientRect.bind(player);
  let scroll = 0, overlayMeasurable = true;
  const scaledRect = ({ left, top, width, height }) => {
    const x = 20 + left * 1.25;
    const y = 30 - scroll + top * 1.25;
    return { left: x, top: y, width: width * 1.25, height: height * 1.25,
      right: x + width * 1.25, bottom: y + height * 1.25 };
  };
  replacement.getBoundingClientRect = () => ({ ...sourceRect(), top: 200 - scroll, bottom: 560 - scroll });
  player.getBoundingClientRect = () => scaledRect(overlayMeasurable ? overlayRect() : { left: 0, top: 0, width: 0, height: 0 });
  for (const [i, offset] of [30, 90, 180].entries()) {
    scroll = offset;
    page.window.dispatchEvent(new Event('scroll'));
    page.render(1140 + i * 4);
    const { left, top, width, height } = replacement.getBoundingClientRect();
    const actual = player.getBoundingClientRect();
    assert.deepEqual([actual.left, actual.top, actual.width, actual.height], [left + (width - height) / 2, top, height, height]);
  }
  overlayMeasurable = false;
  page.window.dispatchEvent(new Event('scroll'));
  page.render(1152);
  assert.ok(!('webVfgHidden' in replacement.dataset));
  overlayMeasurable = true;
  page.window.dispatchEvent(new Event('scroll'));
  page.render(1156);
  assert.equal(player.getBoundingClientRect().top, replacement.getBoundingClientRect().top);

  replacement.dispatchEvent(new Event('waiting'));
  assert.ok(!('webVfgHidden' in replacement.dataset));
  assert.ok(page.sockets.every(socket => socket.readyState === 1));
  replacement.dispatchEvent(new Event('playing'));
  const resumed = await capture(12, replacement, 1167);
  assert.equal(new DataView(resumed).getUint32(0, true) & 1, 1);
  reply(resumed, 18000, 22);
  replacement.paused = true;
  replacement.dispatchEvent(new Event('pause'));
  const resized = page.addVideo(3, 4);
  page.render(1700);
  for (let index = 0; index < 10; index++) page.frame(index, resized, 1701 + index * 1000 / 30);
  page.render(2250);
  assert.equal(player.nextElementSibling, resized);
  assert.deepEqual(JSON.parse(upload.sent.at(-1)), { type: 'configure', width: 4, height: 4, generation: 2 });
  replyConfiguration(upload, output);
  await flush();
  assert.notEqual(page.sourceBuffer, buffer);
  output.onclose({ code: 1006 });
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
  assert.ok(!('webVfgHidden' in resized.dataset));
}

{
  const page = fixture();
  const { connected } = startPage(page);
  configurePage(page);
  await connected;
  page.video.isConnected = false;
  page.render(520);
  page.render(10520);
  assert.ok(page.sockets.every(socket => socket.readyState === 1));
  page.render(10521);
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
}

const stalled = fixture();
const stalledSession = startPage(stalled);
const stalledSockets = configurePage(stalled);
await stalledSession.connected;
stalled.frame(10);
stalled.frame(11);
stalled.copies[1]();
await flush();
stalled.timeout();
assert.match(stalled.document.documentElement.dataset.webVfgLastStatus, /读取视频帧超时/);
stalled.copies[0]();
await flush();
assert.equal(uploaded(stalledSockets.upload).length, 0);
assert.ok(stalled.sockets.every(socket => socket.readyState === 3));

const adaptive = fixture('granted', { slowMse: true });
const player = adaptive.document.createElement('video');
player.paused = true;
player.playbackRate = 1;
player.play = async () => { player.paused = false; };
player.pause = () => { player.paused = true; };
let returnedCredits = 0;
const adaptiveOutput = adaptive.mseOutput(player, { inputWidth: 3840, inputHeight: 2160, mime: 'video/mp4', init: '' },
  () => {}, error => { throw error; }, () => 'direct4k', () => {}, () => returnedCredits++);
await flush();
const adaptiveBuffer = adaptive.sourceBuffer;
adaptiveBuffer.finish();
function appendGroup(index, delay) {
  adaptive.advance(delay);
  adaptiveOutput.append(new Uint8Array([0]), [{ tick: index * 3000 }, { tick: index * 3000 + 1500 }], 1 / 60);
}
function finishGroup(index) {
  adaptiveBuffer.buffered = { length: 1, start: () => 0, end: () => (index + 1) / 30 };
  adaptiveBuffer.finish();
}
appendGroup(0, 0);
finishGroup(0);
assert.equal(player.paused, false);
assert.ok(adaptiveOutput.quality().startupLeadMs > 30 && adaptiveOutput.quality().startupLeadMs < 34);
const initialLead = adaptiveOutput.quality().targetLeadMs;
player.currentTime = .03;
player.dispatchEvent(new Event('waiting'));
assert.ok(adaptiveOutput.quality().targetLeadMs > initialLead);
appendGroup(1, 55);
finishGroup(1);
assert.equal(player.playbackRate, .98);
appendGroup(2, 200);
finishGroup(2);
assert.equal(adaptiveOutput.quality().targetLeadMs, 150);
for (let index = 3; index < 63; index++) {
  player.currentTime = index / 30;
  appendGroup(index, 1000 / 30);
  finishGroup(index);
}
assert.ok(adaptiveOutput.quality().targetLeadMs < 150);
appendGroup(63, 33);
adaptiveOutput.reset();
finishGroup(63);
assert.equal(adaptiveOutput.quality().targetLeadMs, 0);
assert.equal(player.playbackRate, 1);
assert.equal(returnedCredits, 64);
appendGroup(64, 200);
finishGroup(64);
assert.equal(adaptiveOutput.quality().targetLeadMs, initialLead);
adaptiveOutput.dispose();

for (const locale of ['zh-CN', 'en-US']) {
  const page = fixture('granted', { fps: 30, locale });
  const { session, connected } = startPage(page, undefined, 'compact');
  page.render();
  assert.equal(page.panel.textContent, '30 → — FPS');
  const { upload, output } = configurePage(page);
  await connected;
  const diagnostics = () => upload.sent.filter(data => typeof data === 'string')
    .map(data => JSON.parse(data)).filter(packet => packet.type === 'profile');
  assert.deepEqual(diagnostics(), []);
  let tick = 0;
  async function frames(start, end, chooseOutputs = () => true) {
    for (let index = start; index <= end; index++) {
      page.frame(index);
      const at = index * 1000 / 30;
      page.render(at);
      const finishCopy = page.copies.at(-1);
      finishCopy();
      await flush();
      const input = uploaded(upload).at(-1);
      upload.receive({ accepted: timestamp(input) });
      const fragment = fragmentFor(input, tick, 0);
      const count = new DataView(fragment).getUint32(32, true);
      output.receive(fragment);
      await flush();
      for (let i = 0; i < count; i++, tick += 1500) {
        if (chooseOutputs(index, i)) page.presentOutput(tick, at + i * 1000 / 60);
      }
      if (index === start) page.render(at + 1000 / 60);
    }
    page.render(end * 1000 / 30 + 1000 / 60);
  }
  await frames(10, 40);
  assert.equal(page.panel.textContent, '30 → 60 FPS');
  await frames(41, 70, (index, i) => i === 1 || index <= 57);
  assert.equal(page.panel.textContent, '30 → 47 FPS');
  assert.deepEqual(diagnostics(), []);
  const fallbackAt = 70 * 1000 / 30 + 200;
  page.render(fallbackAt);
  assert.equal(page.panel.textContent, '30 → — FPS');
  page.video.paused = true;
  page.video.dispatchEvent(new Event('pause'));
  assert.equal(page.panel.styles.get('display'), 'none');
  page.render(fallbackAt + 16);
  assert.equal(page.panel.styles.get('display'), 'none');
  page.video.paused = false;
  page.video.dispatchEvent(new Event('playing'));
  page.render(fallbackAt + 32);
  assert.equal(page.panel.textContent, '30 → — FPS');
  assert.equal(page.panel.styles.get('display'), 'block');
  page.document.hidden = true;
  page.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(page.panel.styles.get('display'), 'none');
  page.document.hidden = false;
  page.video.seeking = true;
  page.video.dispatchEvent(new Event('seeking'));
  page.render(fallbackAt + 50);
  assert.equal(page.panel.styles.get('display'), 'none');
  page.video.seeking = false;
  page.video.dispatchEvent(new Event('seeked'));
  for (let index = 80; index < 90; index++) page.frame(index);
  page.render();
  assert.equal(page.panel.textContent, '30 → — FPS');

  session.setStatsMode('detailed');
  assert.equal(page.panel.dataset.webVfgStats, 'detailed');
  assert.match(page.panel.textContent, locale === 'zh-CN' ? /正在收集/ : /Collecting stats/);
  assert.deepEqual(diagnostics(), [{ type: 'profile', enabled: true }]);
  session.setStatsMode('compact');
  assert.deepEqual(diagnostics().map(packet => packet.enabled), [true, false]);
  session.setStatsMode('off');
  assert.equal(page.panel, undefined);
  assert.deepEqual(diagnostics().map(packet => packet.enabled), [true, false]);
  session.stop();
}

for (const locale of ['zh-CN', 'en-US']) {
  const zh = locale === 'zh-CN';
  const page = fixture('granted', { fps: 30, locale, slowMse: true });
  const { session, connected } = startPage(page, undefined, 'detailed');
  page.render(300);
  assert.match(page.panel.innerText, zh ? /^原画面\n源 4×4/ : /^Original video\nSource 4×4/);
  assert.match(page.panel.innerText, zh ? /回显帧回调 —/ : /Chrome output callbacks —/);
  const { upload, output } = configurePage(page);
  await connected;
  page.sourceBuffer.finish();

  async function receive(index, tick) {
    page.frame(index);
    page.advance(5);
    page.copies.at(-1)();
    await flush();
    const input = uploaded(upload).at(-1);
    assert.equal(timestamp(input), index / 30);
    upload.receive({ accepted: timestamp(input) });
    const fragment = fragmentFor(input, tick, index);
    const header = new DataView(fragment);
    const sendAt = 1000 + index * 1000 / 30 + 5;
    header.setFloat64(20, sendAt + 2, true);
    header.setFloat64(4, sendAt + 4, true);
    header.setFloat64(12, sendAt + 6, true);
    header.setUint32(28, index, true);
    page.advance(10);
    output.receive(fragment);
  }

  const row = label => {
    const lines = page.panel.innerText.split('\n');
    const index = lines.indexOf(label);
    assert.ok(index >= 0, `Missing ${label} in ${page.panel.innerText}`);
    return lines.slice(index + 1, index + 3);
  };
  const sample = (n, en, cn) => `* ${n} ${zh ? cn : en}`;
  const append = zh ? '片段到达 → MSE 追加完成' : 'Fragment receipt → MSE appended';
  const display = zh ? '取帧 → Chrome 预计呈现' : 'Capture → Chrome expected display';
  const uplink = zh ? '提交上行 → Host 收齐' : 'Upload submission → Host receipt';
  const hostOutput = zh ? '封装完成 → 下行开始' : 'Mux complete → Host send start';
  const outputRate = zh ? 'Chrome 回显帧回调 —' : 'Chrome output callbacks —';
  await receive(10, 0);
  page.advance(16);
  page.sourceBuffer.finish();
  await receive(11, 1500);
  page.advance(12);
  page.sourceBuffer.finish();
  page.presentOutput(1500, 1250);
  page.presentOutput(3000, 1270);
  page.render(1300);
  assert.match(page.panel.innerText, zh ? /^增强画面/ : /^Enhanced video/);
  assert.ok(page.panel.innerText.includes(outputRate));
  assert.match(page.panel.innerText, zh ? /Chrome 回显丢帧 0/ : /Chrome output drops 0/);
  assert.match(page.panel.innerText, zh ? /\* 样本 <20/ : /\* <20 samples/);
  assert.match(page.panel.innerText, zh ? /NV12（共享缓冲）/ : /NV12 \(shared buffer\)/);
  assert.equal(page.panel.innerText.match(/\bms\b/g)?.length, 1);
  assert.match(page.panel.innerText, zh ? /近 1\.0 秒 · 速率 FPS/ : /Last 1\.0 s · rates in FPS/);
  assert.deepEqual(row(append), ['16.0', sample(2, 'groups', '组')]);
  assert.deepEqual(row(display), ['903.3', sample(2, 'frames', '帧')]);
  assert.deepEqual(row(uplink), ['≈2.0', sample(2, 'frames', '帧')]);
  assert.deepEqual(row(hostOutput), ['2.0', sample(2, 'groups', '组')]);

  page.render(1500);
  assert.match(page.panel.innerText, zh ? /^原画面/ : /^Original video/);
  await receive(46, 4500);
  page.video.seeking = true;
  page.video.dispatchEvent(new Event('seeking'));
  page.video.seeking = false;
  page.video.dispatchEvent(new Event('seeked'));
  page.advance(20);
  page.sourceBuffer.finish();
  page.render(2570);
  assert.deepEqual(row(append), ['—', '—']);
  assert.deepEqual(row(display), ['—', '—']);
  assert.deepEqual(row(uplink), ['—', '—']);
  assert.match(page.panel.innerText, zh ? /提交上行 0\.0\n/ : /Upload submitted 0\.0\n/);

  for (let index = 78; index < 87; index++) page.frame(index);
  await receive(87, 6000);
  page.advance(7);
  page.sourceBuffer.finish();
  page.render(3570);
  assert.deepEqual(row(append), ['7.0', sample(1, 'group', '组')]);
  assert.deepEqual(row(display), ['—', '—']);

  await receive(108, 7500);
  const oldBuffer = page.sourceBuffer;
  page.video.videoWidth = 6;
  page.render(3620);
  replyConfiguration(upload, output);
  await flush();
  page.sourceBuffer.finish();
  oldBuffer.finish();
  page.render(4620);
  assert.match(page.panel.innerText, zh ? /^原画面\n源 6×4/ : /^Original video\nSource 6×4/);
  assert.deepEqual(row(append), ['—', '—']);
  assert.deepEqual(row(uplink), ['—', '—']);
  await receive(140, 0);
  page.advance(4);
  page.sourceBuffer.finish();
  page.render(5620);
  assert.deepEqual(row(append), ['4.0', sample(1, 'group', '组')]);
  page.render(10720);
  assert.deepEqual(row(append), ['—', '—']);
  session.stop();
}

console.log('Dual WebSocket handshake, loopback gating, ordered NV12 readback, slow MSE, player replacement, reconfiguration, video stats, seek, and shutdown passed.');
