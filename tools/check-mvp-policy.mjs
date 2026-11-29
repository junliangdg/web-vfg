import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const extensionFile = name => readFile(new URL('../chrome-extension/' + name, import.meta.url), 'utf8');
const event = () => ({ addListener() {} });
const domain = 'https://video.example';

const frameScript = await extensionFile('frame-player.js');
function videoPage(width, height) {
  let onMessage, onFrame;
  const videoEvents = new Map();
  const document = { querySelectorAll: () => [video] };
  const window = { innerWidth: 1920, innerHeight: 1080 };
  document.defaultView = window;
  class Video {
    ownerDocument = document;
    videoWidth = width;
    videoHeight = height;
    dataset = {};
    playbackRate = 1;
    checkVisibility = () => true;
    getRootNode = () => document;
    getBoundingClientRect = () => ({ top: 0, left: 0, right: width, bottom: height });
    requestVideoFrameCallback(callback) { onFrame = callback; }
    addEventListener(type, callback) { videoEvents.set(type, callback); }
  }
  const video = new Video();
  vm.runInNewContext(frameScript, { chrome: { runtime: { onMessage: { addListener: listener => { onMessage = listener; } } } },
    location: { origin: domain }, document, window, HTMLVideoElement: Video });
  return {
    inspect() {
      return new Promise(resolve => onMessage({ type: 'webvfg-frame-inspect', playingOnly: true }, {}, resolve));
    },
    frames(fps, count = 10, stride = 1, precision = 3) {
      for (let i = 0; i < count; i++) {
        onFrame(0, { mediaTime: Number((i * stride / fps).toFixed(precision)), presentedFrames: 1 + i * stride });
      }
    },
    seek() { videoEvents.get('seeking')(); },
    resize(width, height) {
      video.videoWidth = width;
      video.videoHeight = height;
      videoEvents.get('resize')();
    },
  };
}

const fullHd = videoPage(1920, 1080);
assert.match((await fullHd.inspect()).status, /检测源视频帧率/);
assert.equal((await fullHd.inspect()).canStart, false);
fullHd.frames(45);
assert.equal((await fullHd.inspect()).canStart, true);
fullHd.seek();
assert.equal((await fullHd.inspect()).canStart, false);
fullHd.frames(45.1, 10, 1, 6);
assert.match((await fullHd.inspect()).status, /超过 45 FPS/);
fullHd.seek();
fullHd.frames(46, 10, 2);
assert.match((await fullHd.inspect()).status, /超过 45 FPS/);
fullHd.seek();
fullHd.frames(30);
assert.equal((await fullHd.inspect()).canStart, true);
fullHd.resize(2560, 1440);
assert.equal((await fullHd.inspect()).canStart, false);
fullHd.frames(45);
assert.equal((await fullHd.inspect()).canStart, true);
fullHd.resize(1440, 2560);
fullHd.frames(45);
assert.equal((await fullHd.inspect()).canStart, true);
fullHd.resize(1440, 2561);
assert.match((await fullHd.inspect()).status, /超过 2560×1440/);
fullHd.resize(2560, 1441);
assert.match((await fullHd.inspect()).status, /超过 2560×1440/);

const workerScript = await extensionFile('worker.js');
const state = {};
const tab = { id: 1, url: domain + '/watch' };
const popup = 'chrome-extension://example/popup.html';
function worker(allowed) {
  let onMessage, onNativeMessage, inspections = 0;
  const chrome = {
    runtime: {
      getURL: file => 'chrome-extension://example/' + file,
      connectNative: () => ({
        onMessage: { addListener: listener => { onNativeMessage = listener; } },
        onDisconnect: event(),
        postMessage: packet => queueMicrotask(() => onNativeMessage({ requestId: packet.requestId, state: 'idle' })),
      }),
      onStartup: event(), onInstalled: event(), onConnect: event(),
      onMessage: { addListener: listener => { onMessage = listener; } },
    },
    storage: { local: { get: async defaults => structuredClone({ ...defaults, ...state }),
      set: async changes => Object.assign(state, structuredClone(changes)) } },
    tabs: { get: async () => tab, query: async () => [tab], onRemoved: event(), onActivated: event(), onUpdated: event() },
    windows: { onFocusChanged: event() },
    webNavigation: { getAllFrames: async () => [{ frameId: 0, documentId: 'document', url: tab.url }] },
    scripting: { executeScript: async () => { inspections++; } },
    permissions: { contains: async () => allowed },
  };
  vm.runInNewContext(workerScript, { chrome, URL, clearTimeout() {}, setTimeout() {} });
  return {
    get inspections() { return inspections; },
    send: type => data => new Promise((resolve, reject) => onMessage({ type, tabId: tab.id, ...data }, { url: popup },
      result => result.error ? reject(Error(result.error)) : resolve(result))),
  };
}

const initial = worker(false);
assert.equal((await initial.send('preferences')()).enabled, false);
await initial.send('stats')({ enabled: true, migrate: true });
await initial.send('follow')();
assert.equal(state.enabled, true);
assert.deepEqual(state.enabledOrigins, [domain]);
assert.equal(state.showStats, true);

const authorizedRestart = worker(true);
const unauthorizedRestart = worker(false);
await new Promise(setImmediate);
assert.equal(authorizedRestart.inspections, 1);
assert.equal(unauthorizedRestart.inspections, 0);
assert.equal((await authorizedRestart.send('preferences')()).showStats, true);
await authorizedRestart.send('stop')();
const disabledRestart = worker(true);
await new Promise(setImmediate);
assert.equal((await disabledRestart.send('preferences')()).enabled, false);
assert.equal(disabledRestart.inspections, 0);
assert.equal(state.showStats, true);
console.log('MVP source limits and Chrome preference persistence passed.');
