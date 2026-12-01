import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isSharedArrayBuffer } from 'node:util/types';
import vm from 'node:vm';

const script = await readFile(new URL('../chrome-extension/frame-player.js', import.meta.url), 'utf8');
const flush = () => new Promise(setImmediate);
const direct = { port: 14200, ticket: 'direct-ticket' };
const connection = { sessionId: 'session', direct, limits: { longSide: 1920, shortSide: 1080, frameRate: 60 } };

function fixture(permission = 'granted', { width = 4, height = 4, fps = 60, pageWorkers = false } = {}) {
  const sockets = [], iframes = [], ports = [], copies = [], copyTargets = [], workers = [];
  const timers = new Map();
  let now = 0, nextTimer = 0;
  const document = new EventTarget();
  document.documentElement = { dataset: {}, append: frame => iframes.push(frame) };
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
    if (tag === 'video') return new Video();
    const iframe = new EventTarget();
    iframe.style = new Video().style;
    iframe.setAttribute = () => {};
    iframe.remove = () => { iframe.removed = true; };
    iframe.contentWindow = { postMessage: (request, origin, [port]) => {
      iframe.request = { request, origin, port };
    } };
    return iframe;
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
    ArrayBuffer, AbortController, atob, document, WebSocket: Socket, window: new EventTarget(),
    URL: class extends URL { static createObjectURL() { return 'blob:test'; } static revokeObjectURL() {} },
    Blob,
    Worker: pageWorkers ? class {
      sent = [];
      constructor(_url, { name }) { this.name = name; workers.push(this); }
      postMessage(data) { this.sent.push(data); }
      receive(data) { this.onmessage?.({ data }); }
      terminate() { this.terminated = true; }
    } : undefined,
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
      return { state: await permission };
    } } },
    setTimeout(callback) { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout(id) { timers.delete(id); }, requestAnimationFrame() {},
    MessageChannel: class {
      constructor() {
        this.port1 = { close() {}, postMessage: data => this.port2.onmessage?.({ data }) };
        this.port2 = { postMessage: data => this.port1.onmessage?.({ data }) };
      }
    },
    chrome: { runtime: { getURL: name => `chrome-extension://test/${name}`, onMessage: { addListener() {} },
      connect({ name }) {
        const port = { name, disconnect() {}, onMessage: { addListener: handler => { port.receive = handler; } },
          onDisconnect: { addListener() {} } };
        ports.push(port);
        return port;
      } } },
  };
  vm.runInNewContext(script.replace('  chrome.runtime.onMessage.addListener',
    '  globalThis.pipeline = { frameStream, sourceCadence, start, hevcSyncSamples };\n  chrome.runtime.onMessage.addListener'), context);
  return { ...context.pipeline, sockets, iframes, ports, copies, copyTargets, workers, video, document,
    advance: ms => { now += ms; },
    timeout() { const [[id, callback]] = timers; timers.delete(id); callback(); },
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

const stream = fast.frameStream(connection);
let received;
stream.onmessage = event => { received = event; };
await flush();
const [directSocket] = fast.sockets;
assert.match(directSocket.url, /127\.0\.0\.1:14200\/frames\?ticket=direct-ticket$/);
directSocket.open();
stream.send(new ArrayBuffer(24));
const reply = new ArrayBuffer(56);
directSocket.receive(reply);
assert.equal(received.data, reply);
assert.equal(directSocket.sent.length, 1);
assert.equal(stream.transport, 'direct');
assert.equal(fast.iframes.length, 0);
stream.close();

for (const permission of ['prompt', 'denied', 'unavailable']) {
  const fallback = fixture(permission);
  const stream = fallback.frameStream(connection);
  await flush();
  assert.equal(fallback.sockets.length, 0);
  const [iframe] = fallback.iframes;
  iframe.dispatchEvent(new Event('load'));
  assert.deepEqual(Object.keys(iframe.request.request).sort(), ['sessionId', 'type']);
  iframe.request.port.postMessage({ type: 'open' });
  assert.equal(stream.transport, 'transferable');
}

for (const fail of [fallback => fallback.sockets[0].onerror(), fallback => fallback.timeout()]) {
  const fallback = fixture();
  const stream = fallback.frameStream(connection);
  await flush();
  fail(fallback);
  assert.equal(fallback.sockets[0].readyState, 3);
  fallback.timeout();
  assert.equal(fallback.iframes[0].removed, true);
  const [port] = fallback.ports;
  assert.equal(port.name, 'webvfg-frames:session');
  port.receive({ type: 'open' });
  assert.equal(stream.transport, 'relay');
}

const page = fixture();
page.sourceCadence(page.video);
for (let index = 0; index < 10; index++) page.frame(index);
const session = page.start(page.video, connection);
await flush();
const [socket] = page.sockets;
socket.open();
const { width, height, generation } = JSON.parse(socket.sent[0]);
socket.receive({ inputWidth: width, inputHeight: height, generation, pixelFormat: 'hevc-lossless', asyncUplink: true, init: '' });
const send = () => socket.sent.filter(packet => packet instanceof ArrayBuffer).map(packet => {
  const header = new DataView(packet);
  return [Math.round(header.getFloat64(4, true) * 60), header.getUint32(0, true) & 1];
});
const ack = index => socket.receive({ accepted: index / 60 });
async function copy(index) {
  assert.equal(page.copies.length, index + 1);
  page.copies[index]();
  await flush();
}

for (let index = 10; index < 13; index++) {
  page.frame(index);
  await copy(index - 10);
}
assert.deepEqual(send(), [[10, 1], [11, 0]]);
page.frame(13);
assert.equal(page.copies.length, 3);
ack(10);
assert.deepEqual(send(), [[10, 1], [11, 0], [12, 0]]);
await copy(3);
page.advance(30);
ack(11);
assert.equal(send().length, 3);
ack(12);
page.frame(16);
await copy(4);
assert.deepEqual(send().at(-1), [16, 1]);
page.frame(17);
page.frame(18);
assert.equal(page.copies.length, 6);
await copy(5);
await copy(6);
assert.deepEqual(send().at(-1), [17, 0]);
page.video.dispatchEvent(new Event('seeking'));
ack(16);
ack(17);
assert.deepEqual(send(), [[10, 1], [11, 0], [12, 0], [16, 1], [17, 0]]);
session.stop();
const { counters } = JSON.parse(page.document.documentElement.dataset.webVfgLastReport);
assert.equal(counters.sendBufferedFrames, 3);
assert.equal(counters.expiredDrops, 1);
assert.equal(counters.captureGaps, 1);

const qhd = fixture('granted', { width: 2560, height: 1440, fps: 30 });
qhd.sourceCadence(qhd.video);
for (let index = 0; index < 10; index++) qhd.frame(index);
const qhdSession = qhd.start(qhd.video, { ...connection, limits: { longSide: 2560, shortSide: 1440, frameRate: 60 } });
await flush();
const [qhdSocket] = qhd.sockets;
qhdSocket.open();
const config = JSON.parse(qhdSocket.sent[0]);
qhdSocket.receive({ inputWidth: config.width, inputHeight: config.height, generation: config.generation,
  pixelFormat: 'hevc-lossless', asyncUplink: true, init: '' });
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

const parallel = fixture('granted', { pageWorkers: true });
parallel.sourceCadence(parallel.video);
for (let index = 0; index < 10; index++) parallel.frame(index);
const parallelSession = parallel.start(parallel.video, { ...connection, direct: { ...direct,
  outputPort: 14201, outputTicket: 'output-ticket', bufferedPipeline: true } });
await flush();
const [upload, receive] = parallel.workers;
assert.match(upload.sent[0].path, /ticket=direct-ticket&split=1$/);
assert.equal(receive.sent.length, 0);
upload.receive({ type: 'open' });
assert.equal(receive.sent[0].path, '/output?ticket=output-ticket');
receive.receive({ type: 'open' });
const [, , firstCopy, secondCopy] = parallel.workers;
for (const worker of [firstCopy, secondCopy]) worker.receive('ready');
const parallelConfig = JSON.parse(upload.sent[1]);
receive.receive({ type: 'frame', data: JSON.stringify({ ...parallelConfig, inputWidth: parallelConfig.width,
  inputHeight: parallelConfig.height, pixelFormat: 'hevc-lossless', asyncUplink: true, init: '' }) });
parallel.frame(10);
parallel.frame(11);
assert.equal(firstCopy.sent.length, 1);
assert.equal(secondCopy.sent.length, 1);
const uploadedFrames = () => upload.sent.filter(packet => packet instanceof ArrayBuffer);
secondCopy.receive({ packet: secondCopy.sent[0].packet });
await flush();
assert.equal(uploadedFrames().length, 0);
firstCopy.receive({ packet: firstCopy.sent[0].packet });
await flush();
assert.deepEqual(uploadedFrames().map(packet => Math.round(new DataView(packet).getFloat64(4, true) * 60)), [10, 11]);
parallelSession.stop();
assert.ok(parallel.workers.every(worker => worker.terminated));

const split = fixture('denied', { fps: 30 });
split.sourceCadence(split.video);
for (let index = 0; index < 10; index++) split.frame(index);
const splitSession = split.start(split.video, connection);
await flush();
const [iframe] = split.iframes;
iframe.dispatchEvent(new Event('load'));
const bridge = iframe.request.port, downlink = { close() {} }, uploaded = [];
bridge.onmessage = ({ data }) => {
  if (typeof data === 'string' || data instanceof ArrayBuffer) uploaded.push(data);
};
bridge.postMessage({ type: 'open', worker: true, downlink });
const splitConfig = JSON.parse(uploaded.shift());
downlink.onmessage({ data: { type: 'frame', data: JSON.stringify({ ...splitConfig, inputWidth: splitConfig.width,
  inputHeight: splitConfig.height, pixelFormat: 'hevc-lossless', asyncUplink: true, init: '' }) } });
split.frame(10);
split.frame(11);
assert.equal(split.copies.length, 1);
const [scratch] = split.copyTargets;
assert.ok(isSharedArrayBuffer(scratch.buffer));
assert.equal(scratch.length, 24);
scratch.fill(0xa5);
split.copies[0]();
await flush();
assert.equal(split.copies.length, 2);
assert.equal(split.copyTargets[1].buffer, scratch.buffer);
assert.equal(new DataView(uploaded[0]).getUint32(0, true), 3);
assert.deepEqual([...new Uint8Array(uploaded[0], 12)], Array(24).fill(0xa5));

split.video.dispatchEvent(new Event('seeking'));
split.copies[1]();
await flush();
assert.equal(uploaded.length, 1);
bridge.postMessage({ type: 'frame', data: JSON.stringify({ accepted: 10 / 30 }) });
for (let index = 12; index < 22; index++) split.frame(index);
assert.equal(split.copyTargets[2].buffer, scratch.buffer);
split.copies[2](new TypeError('Shared destination unavailable'));
await flush();
assert.ok(!isSharedArrayBuffer(split.copyTargets[3].buffer));
split.copyTargets[3].fill(0x5a);
split.copies[3]();
await flush();
assert.deepEqual([...new Uint8Array(uploaded[1], 12)], Array(24).fill(0x5a));
split.frame(22);
assert.ok(!isSharedArrayBuffer(split.copyTargets[4].buffer));
split.copies[4]();
await flush();
splitSession.stop();
const splitCounters = JSON.parse(split.document.documentElement.dataset.webVfgLastReport).counters;
assert.equal(splitCounters.asyncNv12Readbacks, 1);
assert.equal(splitCounters.asyncNv12Fallbacks, 1);
assert.equal(splitCounters.nv12Inputs, 3);

console.log('Direct WebSocket, split Worker pairing, ordered concurrent readback, single-slot NV12 readback and fallback, expiration, and seek passed.');
