import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { extensionContext } from './extension-i18n-fixture.mjs';

const extensionFile = name => readFile(new URL('../chrome-extension/' + name, import.meta.url), 'utf8');
const event = () => ({ addListener() {} });
const domain = 'https://video.example';

const frameScript = await extensionFile('frame-player.js');
const defaultLimits = { longSide: 2560, shortSide: 1440, frameRate: 45 };
function videoPage(width, height, takingFramesFails = false, cors, locale) {
  let onMessage;
  const videos = [];
  const notifications = [];
  const document = Object.assign(new EventTarget(), { URL: domain + '/watch', querySelectorAll: () => videos });
  const window = Object.assign(new EventTarget(), { innerWidth: 1920, innerHeight: 1080 });
  document.defaultView = window;
  class Video {
    constructor(width, height, takingFramesFails) {
      this.videoWidth = width;
      this.videoHeight = height;
      this.takingFramesFails = takingFramesFails;
    }
    ownerDocument = document;
    readyState = 2;
    isConnected = true;
    dataset = {};
    events = new Map();
    playbackRate = 1;
    checkVisibility = () => true;
    getRootNode = () => document;
    getBoundingClientRect = () => ({ top: 0, left: 0, right: this.videoWidth, bottom: this.videoHeight });
    requestVideoFrameCallback(callback) { this.onFrame = callback; }
    addEventListener(type, callback) { this.events.set(type, callback); }
  }
  class VideoFrame {
    constructor(video) {
      if (video.noFrame) throw new DOMException('No decoded data', 'InvalidStateError');
      if (video.takingFramesFails) throw new DOMException('The frame is not origin-clean.', 'SecurityError');
    }
    colorSpace = { transfer: 'bt709' };
    close() {}
  }
  const video = new Video(width, height, takingFramesFails);
  videos.push(video);
  vm.runInContext(frameScript, extensionContext({ chrome: { storage: { onChanged: event() }, runtime: { onMessage: { addListener: listener => { onMessage = listener; } },
    sendMessage: async message => { notifications.push(structuredClone(message)); } } },
    location: { origin: domain }, origin: domain, URL, document, window, VideoFrame, HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    HTMLVideoElement: Video, webVfgMediaCors: cors }, locale));
  return {
    video,
    embed(url, origin, visible = true) {
      const child = { URL: url, defaultView: { ...window, origin }, querySelectorAll: () => [video] };
      const frame = Object.assign(new Video(width, height), {
        localName: 'iframe', contentDocument: child, checkVisibility: () => visible,
      });
      video.ownerDocument = child;
      document.querySelectorAll = () => [frame];
    },
    addVideo(width, height, blocked = false) { videos.push(new Video(width, height, blocked)); },
    failToLoad() {
      const bounds = video.getBoundingClientRect();
      Object.assign(video, { error: { code: 4 }, readyState: 0, paused: true, videoWidth: 0, videoHeight: 0,
        getBoundingClientRect: () => bounds });
    },
    notifications,
    inspect(limits = defaultLimits, watchCadence = false) {
      return new Promise(resolve => onMessage({ type: 'webvfg-frame-inspect', playingOnly: true, limits, watchCadence }, {}, resolve));
    },
    patch(patchVideo, address) {
      return new Promise(resolve => onMessage({ type: 'webvfg-frame-patch-cors', limits: defaultLimits, patchVideo, address }, {}, resolve));
    },
    frames(fps, count = 10, stride = 1, precision = 3) {
      for (let i = 0; i < count; i++) {
        for (const video of videos) video.onFrame?.(0,
          { mediaTime: Number((i * stride / fps).toFixed(precision)), presentedFrames: 1 + i * stride });
      }
    },
    sample(mediaTime, presentedFrames) { video.onFrame(0, { mediaTime, presentedFrames }); },
    seek() { video.events.get('seeking')(); },
    resize(width, height) {
      video.videoWidth = width;
      video.videoHeight = height;
      video.events.get('resize')();
    },
  };
}

for (const locale of ['en-US', 'fr-FR']) {
  const page = videoPage(1920, 1080, false, undefined, locale);
  assert.match((await page.inspect()).status, /Detecting the source frame rate/);
  page.frames(30);
  assert.equal((await page.inspect()).status, 'Found a 1920×1080 video.');
}

const cadenceWatched = videoPage(1920, 1080);
assert.equal((await cadenceWatched.inspect(defaultLimits, true)).canStart, false);
cadenceWatched.frames(60, 9);
assert.deepEqual(cadenceWatched.notifications, []);
cadenceWatched.frames(60, 12);
assert.deepEqual(cadenceWatched.notifications, [{ type: 'webvfg-source-cadence-ready' }]);
assert.equal((await cadenceWatched.inspect()).canStart, false);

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

for (const [longSide, shortSide, frameRate] of [[1280, 720, 24], [1920, 1080, 30], [2560, 1440, 45], [3840, 2160, 60]]) {
  const limits = { longSide, shortSide, frameRate };
  const page = videoPage(longSide, shortSide);
  await page.inspect(limits);
  page.frames(frameRate, 10, 1, 6);
  assert.equal((await page.inspect(limits)).canStart, true);
  assert.match((await page.inspect({ ...limits, shortSide: shortSide - 1 })).status, /当前视频超过/);
  page.resize(shortSide, longSide);
  page.frames(frameRate, 10, 2, 6);
  assert.equal((await page.inspect(limits)).canStart, true);
  page.seek();
  page.frames(frameRate + 0.1, 10, 1, 6);
  assert.match((await page.inspect(limits)).status, new RegExp(`超过 ${frameRate} FPS`));
}

// A duplicate cannot satisfy the ten-sample gate or hide a source above the configured limit.
for (const frameRate of [24, 30, 45, 60]) {
  const limits = { ...defaultLimits, frameRate };
  for (const fps of [frameRate, frameRate + .1]) {
    const page = videoPage(1280, 720);
    await page.inspect(limits);
    for (let i = 0; i < 9; i++) page.sample(i / fps, i + 1);
    page.sample(8 / fps, 10);
    assert.match((await page.inspect(limits)).status, /检测源视频帧率/);
    page.sample(10 / fps, 11);
    assert.equal((await page.inspect(limits)).canStart, fps === frameRate);
    page.sample(10 / fps, 11);
    assert.equal((await page.inspect(limits)).canStart, fps === frameRate);
    page.sample(10 / fps, 12);
    assert.match((await page.inspect(limits)).status, /检测源视频帧率/);
  }
}

const crossOrigin = videoPage(1920, 1080, true);
await crossOrigin.inspect();
crossOrigin.frames(30);
const blocked = await crossOrigin.inspect();
assert.equal(blocked.canStart, false);
assert.match(blocked.status, /跨域画面/);
crossOrigin.addVideo(1280, 720);
await crossOrigin.inspect();
crossOrigin.frames(30);
const readable = await crossOrigin.inspect();
assert.equal(readable.canStart, true);
assert.match(readable.status, /1280×720/);

const corsCompatible = videoPage(1920, 1080, true, { inspect: () => ({ corsRetry: true }), pending: () => false });
await corsCompatible.inspect();
corsCompatible.frames(30);
const needsCors = await corsCompatible.inspect();
assert.equal(needsCors.canStart, false);
assert.equal(needsCors.corsRetry, true);

for (const [url, origin, visible, allowed] of [
  ['blob:' + domain + '/media', domain, true, true],
  ['about:srcdoc', domain, true, true],
  ['about:blank', domain, true, true],
  [domain + '/watch', domain, true, true],
  ['blob:' + domain + '/media', 'null', true, false],
  ['blob:https://other.example/media', domain, true, false],
  ['about:srcdoc', 'https://other.example', true, false],
  ['about:blank', domain, false, false],
]) {
  const frame = videoPage(640, 360);
  frame.video.currentSrc = 'blob:' + domain + '/stream';
  frame.embed(url, origin, visible);
  await frame.inspect();
  frame.frames(30);
  assert.equal((await frame.inspect()).canStart, allowed);
}
const mseSource = videoPage(1280, 720);
mseSource.video.currentSrc = 'blob:' + domain + '/revoked';
await mseSource.inspect();
mseSource.frames(30);
mseSource.video.noFrame = true;
assert.ok((await mseSource.inspect(defaultLimits, true)).waiting);
mseSource.sample(10 / 30, 11);
assert.ok((await mseSource.inspect(defaultLimits, true)).waiting);
mseSource.sample(11 / 30, 12);
assert.equal(mseSource.notifications.length, 1);
mseSource.video.noFrame = false;
assert.ok((await mseSource.inspect()).canStart);
mseSource.video.mediaKeys = {};
assert.equal((await mseSource.inspect()).canStart, false);

const corsContext = extensionContext({
  location: { origin: domain }, URL, document: { querySelectorAll: () => [] },
  MutationObserver: class { observe() {} },
  chrome: { storage: { onChanged: event(), local: { get: async () => ({}) } } },
});
vm.runInContext(await extensionFile('media-cors.js'), corsContext);
const cors = corsContext.webVfgMediaCors;
const protectedBlob = videoPage(640, 360, true, cors);
protectedBlob.video.currentSrc = 'blob:' + domain + '/blocked';
await protectedBlob.inspect();
protectedBlob.frames(30);
const blockedFrame = await protectedBlob.inspect();
assert.equal(blockedFrame.canStart, false);
assert.ok(!blockedFrame.corsRetry && !blockedFrame.patchAddress);
const source = (src, type = '') => ({ localName: 'source', baseURI: domain, type, getAttribute: () => src });
const media = (src, currentSrc, children = []) => ({
  baseURI: domain, currentSrc, children, dataset: {}, crossOrigin: null, isConnected: true, currentTime: 10,
  hasAttribute: () => src !== null, getAttribute: () => src,
  canPlayType: type => type === 'video/mp4' ? 'probably' : '',
});
const sameOrigin = domain + '/redirect';
const firstMedia = 'https://cdn.example/video.mp4';
const secondMedia = 'https://alt.example/video.mp4';
assert.equal(cors.inspect(media('/redirect', sameOrigin)).corsRetry, true);
assert.equal(cors.inspect(media(null, firstMedia, [
  source(secondMedia, 'video/x-unsupported'), source(firstMedia), source(firstMedia, 'video/mp4'),
])).corsRetry, true);
const distinctSources = [source(firstMedia), source(secondMedia, 'video/mp4')];
assert.equal(cors.inspect(media(null, secondMedia, distinctSources)).corsRetry, true);
const unlisted = cors.inspect(media(null, 'https://other.example/video.mp4', distinctSources));
assert.equal(unlisted.corsRetry, false);
assert.match(unlisted.reason, /未找到/);
assert.match(cors.inspect(media('blob:https://video.example/stream', 'blob:https://video.example/stream')).reason, /无法用原地址重载/);
assert.equal(cors.inspect({ ...media(firstMedia, firstMedia), crossOrigin: 'use-credentials' }).corsRetry, true);
assert.match(cors.inspect({ ...media('http://cdn.example/file', 'http://cdn.example/file'), crossOrigin: 'use-credentials' }).reason, /播放器已设置 CORS/);

async function testFirstFrame(error, interrupts = false) {
  const video = Object.assign(media(firstMedia, firstMedia), { currentTime: 0, readyState: 4, paused: true,
    addEventListener() {}, load() {}, removeAttribute() {} });
  let attempts = 0, seeks = 0, closed = 0;
  Object.assign(corsContext, {
    AbortController, AbortSignal, HTMLMediaElement: { HAVE_METADATA: 1, HAVE_CURRENT_DATA: 2 },
    document: { createElement: () => ({ ...video, get currentTime() { return 0; },
      set currentTime(value) {
        assert.equal(value, 0);
        seeks++;
        if (interrupts) video.currentSrc = secondMedia;
      },
    }) },
    VideoFrame: class {
      constructor() {
        attempts++;
        if (attempts === 1 || error === 'SecurityError') throw new DOMException('test', error);
      }
      close() { closed++; }
    },
    setTimeout: resolve => resolve(),
  });
  assert.ok(cors.retry(video));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cors.pending(), false);
  return [attempts, seeks, closed, video.crossOrigin];
}
assert.deepEqual(await testFirstFrame('InvalidStateError'), [3, 1, 2, 'anonymous']);
assert.deepEqual(await testFirstFrame('SecurityError'), [2, 0, 0, null]);
assert.deepEqual(await testFirstFrame('InvalidStateError', true), [1, 1, 0, null]);

const brokenUrl = 'https://cdn.example/broken.m3u8?signature=abc';
const brokenPlayer = (url = brokenUrl) => Object.assign(media(url, url), {
  error: { code: 4 }, readyState: 0, paused: true, playbackRate: 1, currentTime: 0,
});
Object.assign(corsContext, { origin: domain, crypto });
const broken = brokenPlayer();
const recovery = cors.inspect(broken, false);
assert.ok(recovery.failedHls);
assert.equal(recovery.autoPatch, false);
assert.equal(recovery.patchAddress, brokenUrl);
assert.equal(cors.inspect(brokenPlayer(brokenUrl + '#t=1')).patchAddress, brokenUrl + '#t=1');
assert.equal(cors.retry(broken, true), false);
assert.equal(cors.inspect(brokenPlayer(domain + '/same.m3u8')).patchAddress, domain + '/same.m3u8');
assert.equal(cors.inspect({ ...broken, crossOrigin: 'anonymous' }).patchAddress, brokenUrl);
for (const crossOrigin of ['anonymous', 'use-credentials']) {
  for (const url of [brokenUrl, firstMedia, firstMedia.replace('mp4', 'webm')]) {
    const retry = cors.inspect({ ...brokenPlayer(url), crossOrigin });
    assert.equal(retry.patchAddress, url);
    assert.equal(retry.patchMode, crossOrigin);
    assert.equal(retry.autoPatch, false);
  }
}
for (const invalid of [
  brokenPlayer(firstMedia), brokenPlayer('http://cdn.example/list.m3u8'),
  { ...broken, error: { code: 3 } }, { ...broken, readyState: 2 }, { ...broken, currentSrc: secondMedia },
  { ...broken, mediaKeys: {} }, { ...broken, srcObject: {} }, { ...brokenPlayer(domain + '/unknown'), crossOrigin: 'use-credentials' },
]) assert.equal(cors.inspect(invalid).patchAddress, undefined);
const failedPage = videoPage(640, 360, true, { inspect: () => recovery, pending: () => false });
failedPage.failToLoad();
assert.equal((await failedPage.inspect()).canStart, false);
assert.ok((await failedPage.inspect()).failedHls);
failedPage.addVideo(1280, 720);
await failedPage.inspect();
failedPage.frames(30);
assert.equal((await failedPage.inspect()).canStart, true);

async function tryFailedPlaylist(scenario) {
  const order = [];
  const video = Object.assign(brokenPlayer(), {
    addEventListener() {},
    removeAttribute(name) { if (name === 'crossorigin') this.crossOrigin = null; },
    load() {
      order.push(this.crossOrigin ? 'reload' : 'restore');
      this.error = this.crossOrigin && scenario !== 'reload-error' ? null : { code: 4 };
      this.readyState = this.error ? 0 : 4;
    },
    async play() {
      order.push('play');
      if (scenario === 'manual') throw new DOMException('gesture', 'NotAllowedError');
      this.paused = false;
    },
  });
  Object.assign(corsContext, {
    document: { createElement: () => ({ readyState: 4, currentTime: 0, paused: true,
      addEventListener() {}, removeAttribute() {}, load() {} }) },
    VideoFrame: class {
      constructor(source) {
        order.push(source === video ? 'frame' : 'probe');
        if (scenario === 'unreadable') throw new DOMException('unreadable', 'SecurityError');
      }
      close() {}
    },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval() {}, clearInterval() {}, clearTimeout,
  });
  corsContext.chrome.runtime = { sendMessage: async message => {
    if (message.type === 'webvfg-release-media-rule') { order.push('release'); return; }
    order.push(message.mode);
    if (scenario === 'changed') video.currentSrc = secondMedia;
    if (scenario === 'offline') throw Error('worker unavailable');
    return { confirmed: scenario !== 'revoked' && message.stage === 'ok' };
  } };
  assert.ok(cors.retryPatched(video, brokenUrl, 'rule'));
  await new Promise(setImmediate);
  assert.equal(cors.pending(), false);
  assert.equal(cors.needsPlay(video), scenario === 'manual');
  if (scenario === 'offline') {
    assert.match(cors.previousFailure(video), /后台未确认/);
    assert.equal(cors.inspect(video, false).patchAddress, brokenUrl);
  }
  if (video.crossOrigin) {
    cors.stopPatched('rule');
    await new Promise(setImmediate);
  }
  assert.equal(video.crossOrigin, null);
  assert.equal(video.error.code, 4);
  return order;
}
for (const scenario of ['changed', 'revoked', 'unreadable', 'offline']) {
  assert.deepEqual(await tryFailedPlaylist(scenario), ['probe', 'anonymous', 'release']);
}
assert.deepEqual(await tryFailedPlaylist('success'), ['probe', 'anonymous', 'reload', 'play', 'frame', 'restore', 'release']);
assert.deepEqual(await tryFailedPlaylist('manual'), ['probe', 'anonymous', 'reload', 'play', 'restore', 'release']);
assert.deepEqual(await tryFailedPlaylist('reload-error'), ['probe', 'anonymous', 'reload', 'restore', 'release']);

for (const scenario of ['relative', 'sources', 'changed', 'reload-error', 'credentialed']) {
  const originalMode = scenario === 'credentialed' ? 'use-credentials' : null;
  const mode = originalMode ?? 'anonymous';
  const original = scenario === 'sources' ? null : '//cdn.example/video.mp4';
  const route = '/.well-known/web-vfg/' + crypto.randomUUID();
  const alias = domain + route;
  const probes = [];
  let raw = original, released = 0;
  const video = Object.assign(media(original, firstMedia, distinctSources), {
    currentTime: 0, readyState: 4, paused: true, playbackRate: 1, crossOrigin: originalMode, addEventListener() {},
    hasAttribute: name => name === 'src' && raw !== null,
    getAttribute(name) { return name === 'src' ? raw : this.crossOrigin; },
    setAttribute(name, value) {
      if (name === 'src') raw = value;
      if (name === 'crossorigin') this.crossOrigin = value;
    },
    removeAttribute(name) {
      if (name === 'src') raw = null;
      if (name === 'crossorigin') this.crossOrigin = null;
    },
    load() {
      this.currentSrc = raw ? new URL(raw, domain).href : firstMedia;
      this.error = scenario === 'reload-error' && raw === alias ? { code: 4 } : null;
    },
  });
  corsContext.VideoFrame = class {
    constructor(element) {
      if (element === video) return;
      probes.push([element.src, element.crossOrigin]);
      if (element.src !== alias) throw new DOMException('blocked', 'SecurityError');
    }
    close() {}
  };
  corsContext.chrome.runtime = { sendMessage: async message => {
    if (message.type === 'webvfg-release-media-rule') { released++; return; }
    return message.stage === 'ok' ? { confirmed: true } : { retryWithPlaylist: true, route };
  } };
  assert.ok(cors.retry(video));
  await new Promise(setImmediate);
  assert.equal(raw, original);
  assert.ok(cors.retryPatched(video, firstMedia, 'route'));
  await new Promise(setImmediate);
  assert.deepEqual(probes.slice(-2), [[firstMedia, mode], [alias, mode]]);
  if (originalMode) assert.ok(probes.every(([, requested]) => requested === originalMode));
  if (scenario !== 'reload-error') {
    assert.equal(raw, alias);
    assert.equal(video.crossOrigin, mode);
    if (scenario === 'changed') video.setAttribute('src', secondMedia);
    cors.stopPatched('route');
    await new Promise(setImmediate);
  }
  assert.equal(released, 1);
  assert.equal(raw, scenario === 'changed' ? secondMedia : original);
  assert.equal(video.crossOrigin, originalMode);
  assert.equal(video.error, null);
}

const workerScript = await extensionFile('worker.js');
const state = {};
const tab = { id: 1, url: domain + '/watch', active: true };
const popup = 'chrome-extension://example/popup.html';
const probeHost = { state: 'idle', port: 14200, permissionProbe: true, ticket: 'permission-ticket', proof: 'permission-proof' };
function worker(allowed, embeddedFrames = [], inspectedVideos = {}, visibleEmbeds = [], nativeStatus = { state: 'idle' },
  loopback = 'granted', probe = async () => 'failed', browserError, locale) {
  let onMessage, onNativeMessage, onSocketError, onGranted, onRevoked, inspections = 0, wake;
  const frames = [{ frameId: 0, documentId: 'document', url: tab.url }, ...embeddedFrames];
  const messages = [], nativeActions = [], broadcasts = [];
  let disconnects = 0, idleCheck;
  const chrome = {
    runtime: {
      getURL: file => 'chrome-extension://example/' + file,
      connectNative: () => ({
        disconnect() { disconnects++; },
        onMessage: { addListener: listener => { onNativeMessage = listener; } },
        onDisconnect: event(),
        postMessage: packet => {
          nativeActions.push(packet.action);
          const result = typeof nativeStatus === 'function' ? nativeStatus(packet) : nativeStatus;
          queueMicrotask(() => onNativeMessage({ requestId: packet.requestId, ...result }));
        },
      }),
      onStartup: event(), onInstalled: event(),
      sendMessage: async message => { broadcasts.push(structuredClone(message)); },
      onMessage: { addListener: listener => { onMessage = listener; } },
    },
    storage: { local: { get: async defaults => structuredClone({ ...defaults, ...state }),
      set: async changes => Object.assign(state, structuredClone(changes)) } },
    tabs: { get: async () => tab, query: async () => [tab], onRemoved: event(),
      onActivated: { addListener: listener => { wake = listener; } }, onUpdated: event(),
      sendMessage: async (_tabId, message, { documentId }) => {
        messages.push(structuredClone(message));
        if (message.type === 'webvfg-frame-patch-cors') return inspectedVideos.patch?.() ?? true;
        if (message.type === 'webvfg-frame-embeds') return visibleEmbeds;
        if (message.type === 'webvfg-frame-loopback') return loopback;
        if (message.type === 'webvfg-frame-request-loopback') return probe();
        if (message.type === 'webvfg-frame-verify-loopback') return 'reachable';
        if (message.type === 'webvfg-frame-start' && browserError) {
          const endpoint = `ws://127.0.0.1:${message.direct.port}/frames?ticket=${message.direct.ticket}`;
          onSocketError({ tabId: tab.id, url: endpoint, error: browserError });
          onSocketError({ tabId: tab.id, url: endpoint, error: 'net::ERR_ABORTED' });
          onSocketError({ tabId: tab.id + 1, url: endpoint, error: 'net::ERR_CONNECTION_REFUSED' });
          onSocketError({ tabId: tab.id, url: `${endpoint}stale`, error: 'net::ERR_CONNECTION_REFUSED' });
          return { handshake: { stage: 'upload', summary: chrome.i18n.getMessage('socketFailure',
            [chrome.i18n.getMessage('uploadSocketLabel'), chrome.i18n.getMessage('socketHandshakeFailed'), message.direct.port]) },
          error: chrome.i18n.getMessage('videoRetained') };
        }
        return inspectedVideos[documentId];
      } },
    windows: { onFocusChanged: event() },
    webNavigation: { getAllFrames: async () => frames, getFrame: async ({ documentId }) => frames.find(frame => frame.documentId === documentId),
      onCommitted: event() },
    declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: async change => inspectedVideos.updateRules?.(change) },
    webRequest: { onBeforeRedirect: event(), onHeadersReceived: event(), onResponseStarted: event(), onErrorOccurred: { addListener: (listener, filter) => {
      if (filter.types.includes('websocket')) onSocketError = listener;
    } } },
    scripting: { executeScript: async options => { inspections++; return [{ result: options.func && inspectedVideos.blobOrigin }]; },
      getRegisteredContentScripts: async () => [], registerContentScripts: async () => {} },
    permissions: { contains: async ({ origins }) => origins.every(origin => allowed === true || allowed?.has?.(origin)),
      onAdded: { addListener(listener) { onGranted = listener; } },
      onRemoved: { addListener(listener) { onRevoked = listener; } } },
  };
  let now = Date.now();
  vm.runInContext(workerScript, extensionContext({ chrome, URL, performance, crypto, AbortController, Date: { now: () => now },
    clearTimeout(timer) { if (timer && timer === idleCheck) idleCheck = undefined; },
    setTimeout(callback, delay) { if (delay === 30000) return idleCheck = callback; } }, locale));
  return {
    get disconnects() { return disconnects; },
    async checkIdle() { assert.ok(idleCheck); idleCheck(); await new Promise(setImmediate); },
    advance(ms) { now += ms; },
    messages,
    nativeActions,
    broadcasts,
    frames,
    async sourceMessage(type, sender = { tab, documentId: 'document', documentLifecycle: 'active' }) {
      onMessage({ type }, sender, () => {});
      await new Promise(setImmediate);
    },
    async detectAgain() { wake(); await new Promise(setImmediate); },
    async changePermission(grant) { (grant ? onGranted : onRevoked)(); await new Promise(setImmediate); },
    get inspections() { return inspections; },
    send: type => data => new Promise((resolve, reject) => onMessage({ type, tabId: tab.id, ...data }, { url: popup },
      result => result.error ? reject(Error(result.error)) : resolve(result))),
  };
}

const initial = worker(false);
state.gpuBoost = true;
assert.equal('gpuBoost' in await worker(false).send('preferences')(), false);
await assert.rejects(initial.send('gpu-boost')({ gpuBoost: true }));
assert.deepEqual(initial.nativeActions, []);
delete state.gpuBoost;
assert.equal((await initial.send('preferences')()).enabled, false);
assert.equal((await initial.send('preferences')()).statsMode, 'off');
assert.deepEqual(structuredClone((await initial.send('preferences')()).sourceLimits), { resolution: 1440, frameRate: 45 });
await initial.send('source-limits')({ resolution: 2160 });
await initial.send('source-limits')({ frameRate: 60 });
await assert.rejects(initial.send('source-limits')({ frameRate: 50 }), /有效的开启阈值/);
assert.deepEqual(state.sourceLimits, { resolution: 2160, frameRate: 60 });
assert.equal((await initial.send('stats')({ mode: 'compact' })).statsMode, 'compact');
await assert.rejects(initial.send('stats')({ mode: 'unknown' }), /有效的视频统计档位/);
await initial.send('follow')();
assert.equal(state.enabled, true);
assert.deepEqual(state.enabledOrigins, [domain]);
assert.equal(state.statsMode, 'compact');

const authorizedRestart = worker(true);
const unauthorizedRestart = worker(false);
await new Promise(setImmediate);
assert.equal(authorizedRestart.inspections, 1);
assert.equal(unauthorizedRestart.inspections, 0);
assert.deepEqual(authorizedRestart.messages[0].limits, { longSide: 3840, shortSide: 2160, frameRate: 60 });
assert.equal((await authorizedRestart.send('preferences')()).statsMode, 'compact');
await authorizedRestart.send('stop')();
const disabledRestart = worker(true);
await new Promise(setImmediate);
assert.equal((await disabledRestart.send('preferences')()).enabled, false);
assert.equal(disabledRestart.inspections, 0);

const playingVideo = { canStart: true, playing: true, width: 1920, height: 1080 };
const idleWorker = worker(true, [], { document: playingVideo });
await idleWorker.send('status')();
await idleWorker.send('stop')({ popupId: 'closed' });
await idleWorker.send('inspect')({ popupId: 'closed' });
await idleWorker.sourceMessage('webvfg-source-resumed');
assert.deepEqual(idleWorker.nativeActions, []);
await idleWorker.send('inspect')({ popupId: 'reopened' });
await idleWorker.checkIdle();
assert.equal(idleWorker.disconnects, 0);
await idleWorker.sourceMessage('webvfg-source-preparation-invalidated');
await idleWorker.checkIdle();
assert.equal(idleWorker.disconnects, 1);
await idleWorker.send('status')();
assert.deepEqual(idleWorker.nativeActions, ['prepare', 'cancel-prepare', 'status']);
await idleWorker.send('inspect')({ popupId: 'reopened' });
await idleWorker.send('stop')({ popupId: 'reopened' });
assert.equal(idleWorker.disconnects, 2);
await idleWorker.send('inspect')({ popupId: 'reopened' });
assert.equal(idleWorker.nativeActions.at(-1), 'status');
const preparationWorker = worker(true, [], { document: playingVideo });
await preparationWorker.send('inspect')({ popupId: 'popup-one' });
await preparationWorker.send('inspect')({ popupId: 'popup-one' });
assert.deepEqual(preparationWorker.nativeActions, ['prepare']);
await preparationWorker.sourceMessage('webvfg-source-preparation-invalidated');
assert.deepEqual(preparationWorker.nativeActions, ['prepare', 'cancel-prepare']);
const unapprovedPreparation = worker(true, [], { document: playingVideo }, [], { state: 'idle' }, 'prompt');
await unapprovedPreparation.send('inspect')({ popupId: 'popup-two' });
assert.deepEqual(unapprovedPreparation.nativeActions, []);
const oldPreparationHost = worker(true, [], { document: playingVideo }, [], packet => packet.action === 'prepare' ?
  { errorCode: 'invalid_request', error: 'Invalid native command.' } : { state: 'idle' });
await oldPreparationHost.send('inspect')({ popupId: 'popup-three' });
await oldPreparationHost.send('follow')();
assert.deepEqual(oldPreparationHost.nativeActions, ['prepare', 'status', 'start']);
await oldPreparationHost.send('stop')();

const cadenceResults = { document: { waiting: true, score: 1 } };
const cadenceWorker = worker(true, [], cadenceResults);
await cadenceWorker.send('follow')();
assert.ok(!cadenceWorker.nativeActions.includes('start'));
cadenceResults.document = playingVideo;
await cadenceWorker.sourceMessage('webvfg-source-cadence-ready', { tab: { ...tab, active: false }, documentId: 'document' });
assert.ok(!cadenceWorker.nativeActions.includes('start'));
await cadenceWorker.sourceMessage('webvfg-source-cadence-ready');
assert.ok(cadenceWorker.nativeActions.includes('start'));
assert.deepEqual(cadenceWorker.broadcasts, [{ type: 'webvfg-refresh-popup', tabId: tab.id }]);
await cadenceWorker.send('stop')();
assert.equal(state.statsMode, 'compact');

const running = worker(true, [], { document: playingVideo }, [], { state: 'running', owner: '1:document' });
await running.send('inspect')({ popupId: 'settings' });
await running.sourceMessage('webvfg-source-preparation-invalidated');
await running.checkIdle();
assert.equal(running.disconnects, 0);
running.messages.length = 0;
await running.send('status')();
await running.send('source-limits')({ resolution: 720, frameRate: 24 });
assert.deepEqual(running.messages, [{ type: 'webvfg-frame-limits', limits: { longSide: 1280, shortSide: 720, frameRate: 24 } }]);
for (const mode of ['detailed', 'compact', 'off']) {
  assert.equal((await running.send('stats')({ mode })).statsMode, mode);
  assert.equal((await running.send('status')()).statsMode, mode);
  assert.deepEqual(running.messages.at(-1), { type: 'webvfg-frame-stats', mode });
}

const embeddedOrigin = 'https://embed.example';
const embeddedPermission = embeddedOrigin + '/*';
const embeddedFrames = [
  { frameId: 1, parentFrameId: 0, documentId: 'embedded', url: embeddedOrigin + '/player' },
  { frameId: 2, parentFrameId: 0, documentId: 'small', url: 'https://small.example/ad' },
  { frameId: 3, parentFrameId: 0, documentId: 'hidden', url: 'https://hidden.example/ad' },
];
const inspectedVideos = {
  document: blocked,
  embedded: { canStart: true, canStop: false, score: 1 },
};
const hints = [{ origin: embeddedOrigin, score: 300000 }, { origin: 'https://small.example', score: 35000 }];
const blobFrame = [{ ...embeddedFrames[0], url: 'blob:' + embeddedOrigin + '/player' }];
assert.equal((await worker(false, blobFrame, inspectedVideos, hints).send('inspect')()).embeddedSite, embeddedPermission);
for (const blobOrigin of [embeddedOrigin, 'null', domain]) {
  const page = worker(new Set([embeddedPermission]), blobFrame, { ...inspectedVideos, blobOrigin });
  assert.equal((await page.send('inspect')()).canStart, blobOrigin === embeddedOrigin);
}
const ungrantedEmbed = worker(false, embeddedFrames, inspectedVideos, hints);
const ungrantedSelection = await ungrantedEmbed.send('inspect')();
assert.equal(ungrantedSelection.canStart, false);
assert.equal(ungrantedSelection.embeddedSite, embeddedPermission);
assert.equal(ungrantedEmbed.inspections, 1);
const grantedEmbed = worker(new Set([embeddedPermission]), embeddedFrames, inspectedVideos);
const grantedSelection = await grantedEmbed.send('inspect')();
assert.equal(grantedSelection.documentId, 'embedded');
assert.equal(grantedSelection.origin, embeddedOrigin);
assert.equal(grantedEmbed.inspections, 2);
const unreadableEmbed = worker(false, embeddedFrames, inspectedVideos);
assert.equal((await unreadableEmbed.send('inspect')()).embeddedSite, undefined);
const redirectedHint = [{ origin: 'https://redirect.example', score: 300000 }];
const redirectedEmbed = worker(false, embeddedFrames.slice(0, 1), inspectedVideos, redirectedHint);
assert.equal((await redirectedEmbed.send('inspect')()).embeddedSite, embeddedPermission);
const ambiguousEmbed = worker(false, embeddedFrames, inspectedVideos, redirectedHint);
assert.equal((await ambiguousEmbed.send('inspect')()).embeddedSite, undefined);

const laterAllowed = new Set();
const embedPrompt = worker(laterAllowed, embeddedFrames.slice(0, 1), { ...inspectedVideos, document: blocked }, redirectedHint,
  probeHost, 'prompt');
await embedPrompt.send('follow')({ requestLoopback: true, embeddedSite: embeddedPermission });
assert.ok(!embedPrompt.messages.some(message => message.type === 'webvfg-frame-request-loopback'));
assert.match((await embedPrompt.send('status')()).followStatus, /等待授权检测嵌入播放器/);
laterAllowed.add(embeddedPermission);
await embedPrompt.detectAgain();
assert.ok(embedPrompt.messages.some(message => message.type === 'webvfg-frame-request-loopback'));
await embedPrompt.send('stop')();

const corsWorker = worker(true, [], { document: needsCors });
await corsWorker.send('follow')();
assert.deepEqual(corsWorker.messages.map(message => message.type), ['webvfg-frame-inspect', 'webvfg-frame-loopback', 'webvfg-frame-cors']);
assert.deepEqual(corsWorker.messages[2].limits, corsWorker.messages[0].limits);
assert.deepEqual(corsWorker.nativeActions, []);
await corsWorker.send('stop')();

const denied = worker(true, [], { document: { canStart: true } }, [], { state: 'idle' }, 'denied');
await denied.send('follow')();
const deniedStatus = await denied.send('status')();
assert.match(deniedStatus.followStatus, /video\.example.*回环网络访问.*继续播放原视频/);
assert.equal((await denied.send('inspect')()).loopback.settingsSite, domain);
assert.ok(!denied.nativeActions.includes('start'));
await denied.send('stop')();

const waitingCors = worker(true, [], { document: needsCors }, [], { state: 'idle' }, 'prompt');
await waitingCors.send('follow')();
assert.ok(!waitingCors.messages.some(message => message.type === 'webvfg-frame-cors'));
assert.ok(!waitingCors.messages.some(message => message.type === 'webvfg-frame-request-loopback'));
assert.ok(!waitingCors.nativeActions.includes('start'));
assert.equal((await waitingCors.send('inspect')()).loopback.settingsSite, domain);
await waitingCors.send('stop')();

const loadingVideos = { document: { canStart: false, waiting: true, score: 1, status: '正在检测源视频帧率。' } };
const userPrompt = worker(true, [], loadingVideos, [], probeHost, 'prompt');
await userPrompt.send('follow')({ requestLoopback: true });
assert.ok(!userPrompt.messages.some(message => message.type === 'webvfg-frame-request-loopback'));
assert.match((await userPrompt.send('status')()).followStatus, /视频就绪后继续/);
loadingVideos.document = needsCors;
await userPrompt.detectAgain();
await userPrompt.detectAgain();
assert.deepEqual(userPrompt.messages.filter(message => message.type === 'webvfg-frame-request-loopback'),
  [{ type: 'webvfg-frame-request-loopback', port: 14200, ticket: probeHost.ticket, proof: probeHost.proof }]);
assert.ok(!userPrompt.messages.some(message => message.type === 'webvfg-frame-cors'));
assert.ok(!userPrompt.nativeActions.includes('start'));
assert.match((await userPrompt.send('inspect')()).loopback.status, /权限仍为「询问」/);
await userPrompt.send('follow')({ requestLoopback: true });
assert.equal(userPrompt.messages.filter(message => message.type === 'webvfg-frame-request-loopback').length, 2);
await userPrompt.send('stop')();

const undelivered = worker(true, [], { document: needsCors }, [], probeHost, 'prompt', async () => {
  throw Error('Receiving end does not exist.');
});
await undelivered.send('follow')({ requestLoopback: true });
await undelivered.detectAgain();
assert.match((await undelivered.send('inspect')()).loopback.status, /授权请求未送达/);
assert.ok(!undelivered.nativeActions.includes('start'));
await undelivered.send('stop')();

const reachable = worker(true, [], { document: needsCors }, [], probeHost, 'prompt', async () => 'reachable');
await reachable.send('follow')({ requestLoopback: true });
await new Promise(setImmediate);
assert.equal((await reachable.send('inspect')()).loopback, undefined);
assert.equal(reachable.messages.filter(message => message.type === 'webvfg-frame-request-loopback').length, 1);
assert.ok(reachable.messages.some(message => message.type === 'webvfg-frame-cors'));
await reachable.send('stop')();

const oldHost = worker(true, [], { document: needsCors }, [], { state: 'idle', port: 14200 }, 'prompt');
await oldHost.send('follow')({ requestLoopback: true });
assert.match((await oldHost.send('inspect')()).loopback.status, /本机后台和扩展一起更新/);
assert.ok(!oldHost.messages.some(message => message.type === 'webvfg-frame-request-loopback'));
await oldHost.send('stop')();

const nextDocument = worker(true, [], { ...loadingVideos, document: { waiting: true }, next: needsCors }, [],
  probeHost, 'prompt');
await nextDocument.send('follow')({ requestLoopback: true });
nextDocument.frames[0].documentId = 'next';
await nextDocument.detectAgain();
assert.ok(!nextDocument.messages.some(message => message.type === 'webvfg-frame-request-loopback'));
await nextDocument.send('stop')();

const blockedEmbed = worker(true, embeddedFrames, inspectedVideos, hints, { state: 'idle' }, 'policy-blocked');
const blockedEmbedPermission = (await blockedEmbed.send('inspect')()).loopback;
assert.match(blockedEmbedPermission.status, /权限策略禁止 https:\/\/embed\.example.*独立标签页/);
assert.equal(blockedEmbedPermission.settingsSite, undefined);

const waitingEmbed = worker(true, embeddedFrames, inspectedVideos, hints, { state: 'idle' }, 'prompt');
const waitingEmbedPermission = (await waitingEmbed.send('inspect')()).loopback;
assert.match(waitingEmbedPermission.status, /播放器来自 https:\/\/embed\.example.*允许 https:\/\/video\.example/);
assert.equal(waitingEmbedPermission.settingsSite, domain);

const insecure = worker(true, [], { document: needsCors }, [], { state: 'idle' }, 'insecure');
const insecurePermission = (await insecure.send('inspect')()).loopback;
assert.match(insecurePermission.status, /不安全上下文.*HTTPS/);
assert.equal(insecurePermission.settingsSite, undefined);

for (const [locale, expected] of [
  ['zh-CN', /HTTP 回环探测成功.*net::ERR_BLOCKED_BY_CLIENT.*放行 Web VFG 的本机 WebSocket 后重试.*已保留原视频/],
  ['en-US', /handshake failed.*HTTP loopback probe reached the same port.*net::ERR_BLOCKED_BY_CLIENT.*original video keeps playing/],
]) {
  const browserBlocked = worker(true, [], { document: { canStart: true } }, [], {
    ...probeHost, probePort: probeHost.port, sessionId: 'test-session', directTicket: 'upload-ticket',
    outputPort: 14201, outputTicket: 'output-ticket', upload: 'not-received',
  }, 'granted', undefined, 'net::ERR_BLOCKED_BY_CLIENT', locale);
  await browserBlocked.send('follow')();
  const blockedStatus = (await browserBlocked.send('status')()).followStatus;
  assert.match(blockedStatus, expected);
  assert.doesNotMatch(blockedStatus, /ticket|ERR_ABORTED|ERR_CONNECTION_REFUSED/);
  assert.equal(browserBlocked.messages.filter(message => message.type === 'webvfg-frame-handshake-status').at(-1).status, blockedStatus);
  await browserBlocked.send('stop')();
}

const hostDiagnostic = 'Private Host diagnostic for the log';
for (const [locale, missingRuntime, unknownError] of [
  ['zh-CN', /本机安装缺少插帧组件.*Install-Web-VFG/, /本机后台发生错误/],
  ['en-US', /native installation is missing.*Install-Web-VFG/, /native host encountered an error/],
  ['fr-FR', /native installation is missing.*Install-Web-VFG/, /native host encountered an error/],
]) {
  for (const [errorCode, expected] of [['runtime_missing', missingRuntime], ['future_code', unknownError], [undefined, unknownError]]) {
    const page = worker(true, [], { document: playingVideo }, [], { errorCode, error: hostDiagnostic }, 'granted', undefined, undefined, locale);
    await page.send('inspect')({ popupId: 'diagnostic' });
    const { unavailable } = await page.send('status')();
    assert.match(unavailable, expected);
    assert.doesNotMatch(unavailable, /Private Host diagnostic|future_code/);
  }
}

const hlsOrigin = 'https://cdn.example';
const masterPlaylist = `${hlsOrigin}/stream?token=main`;
const variantPlaylist = `${hlsOrigin}/video/copy.m3u8?token=v`;
const audioPlaylist = `${hlsOrigin}/audio/main.m3u8`;
const videoPlaylistBody = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4?token=i"\n#EXTINF:2,\none.m4s?token=1\n#EXT-X-ENDLIST\n';
const playlists = new Map([
  [masterPlaylist, '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="A,B",URI="audio/main.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=640000,AUDIO="aud"\nvideo/copy.m3u8?token=v\n'],
  [variantPlaylist, videoPlaylistBody],
  [audioPlaylist, '#EXTM3U\n#EXTINF:2,\nsound.ts\n#EXT-X-ENDLIST\n'],
]);
const manifestRequests = [];
const playlistResponses = new Map();
let installedMediaRules = [];
const mediaEvents = {};
const mediaEvent = name => ({ addListener(listener, filter) {
  if (filter.types.includes('media')) mediaEvents[name] = listener;
} });
const fullRequests = [];
const grantedHlsSites = new Set([domain + '/*', hlsOrigin + '/*']);
const hlsContext = extensionContext({
  URL, AbortSignal, AbortController, TextDecoder, TextEncoder, crypto, setTimeout, clearTimeout,
  chrome: {
    runtime: { getURL: name => name, onMessage: event(), onStartup: event(), onInstalled: event() },
    storage: { local: { get: async defaults => defaults } },
    declarativeNetRequest: { MAX_NUMBER_OF_SESSION_RULES: 5000, MAX_NUMBER_OF_REGEX_RULES: 1000,
      getSessionRules: async () => installedMediaRules, isRegexSupported: async () => ({ isSupported: true }),
      updateSessionRules: async ({ addRules = [], removeRuleIds = [] }) => {
        installedMediaRules = installedMediaRules.filter(rule => !removeRuleIds.includes(rule.id)).concat(addRules);
      } },
    webRequest: { onBeforeRedirect: mediaEvent('redirect'), onHeadersReceived: mediaEvent('headers'), onResponseStarted: mediaEvent('started'),
      onErrorOccurred: mediaEvent('failed') },
    tabs: { onRemoved: event(), onActivated: event(), onUpdated: event(), sendMessage: async (_, message) => {
      mediaEvents.token = message.ruleToken;
      return true;
    } },
    windows: { onFocusChanged: event() }, webNavigation: { onCommitted: event(), getFrame: async () => ({ documentId: 'player' }) },
    permissions: { onAdded: event(), onRemoved: event(), contains: async ({ origins }) => origins.every(site => grantedHlsSites.has(site)) },
  },
  fetch: async (url, options) => {
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'manual');
    if (options.headers.Range === undefined) fullRequests.push(url);
    else assert.equal(options.headers.Range, 'bytes=0-');
    manifestRequests.push(url);
    assert.ok(playlists.has(url));
    const response = playlistResponses.get(url);
    return typeof response === 'function' ? response(options) : response?.clone() ?? new Response(playlists.get(url));
  },
});
vm.runInContext(workerScript, hlsContext);
const clearResources = await hlsContext.hlsResources(masterPlaylist);
assert.deepEqual([...clearResources.media], [
  audioPlaylist, variantPlaylist, `${hlsOrigin}/audio/sound.ts`, `${hlsOrigin}/video/init.mp4?token=i`, `${hlsOrigin}/video/one.m4s?token=1`,
]);
assert.equal(clearResources.keys.size, 0);
assert.deepEqual(manifestRequests, [masterPlaylist, audioPlaylist, variantPlaylist]);
playlistResponses.set(masterPlaylist, new Response(null, { status: 403 }));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /^Error: HLS 入口清单返回 HTTP 403。$/);
playlistResponses.set(masterPlaylist, new Response(null, { status: 403 }));
const pageManifestRequests = [];
const pageResources = await hlsContext.hlsResources(masterPlaylist, async url => {
  pageManifestRequests.push(url);
  return { text: playlists.get(url) };
});
assert.deepEqual(pageManifestRequests, [masterPlaylist]);
assert.deepEqual([...pageResources.media], [...clearResources.media]);
await assert.rejects(hlsContext.hlsResources(masterPlaylist, async () => ({ status: 403 })), /页面重试后返回 HTTP 403/);
await assert.rejects(hlsContext.hlsResources(masterPlaylist, async () => ({ failure: 'network' })), /播放器页面均无法读取/);
playlistResponses.set(masterPlaylist, () => { throw Error('network'); });
await assert.rejects(hlsContext.hlsResources(masterPlaylist, async () => ({ failure: 'timeout' })), /入口清单.*页面重试时超时/);
assert.deepEqual([...(await hlsContext.hlsResources(masterPlaylist, async () => ({ text: playlists.get(masterPlaylist) }))).media],
  [...clearResources.media]);
playlistResponses.delete(masterPlaylist);
playlistResponses.set(variantPlaylist, Response.redirect(`${hlsOrigin}/other`, 302));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /HLS 子清单请求发生重定向/);
playlistResponses.set(variantPlaylist, new Response('<html>', { headers: { 'Content-Type': 'text/html' } }));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /HLS 子清单返回 HTML/);
playlistResponses.set(variantPlaylist, new Response(videoPlaylistBody, { status: 206, headers: { 'Content-Range': 'bytes 0-7/100' } }));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /HLS 子清单仅返回了部分内容/);
assert.deepEqual(fullRequests, [variantPlaylist]);
for (const status of [416, 206]) {
  playlistResponses.set(variantPlaylist, ({ headers }) => headers.Range ?
    new Response('partial', { status }) : new Response(videoPlaylistBody));
  assert.deepEqual([...(await hlsContext.hlsResources(masterPlaylist)).media], [...clearResources.media]);
}
assert.equal(fullRequests.length, 3);
playlistResponses.set(variantPlaylist, ({ headers }) => headers.Range ?
  new Response('short', { status: 206, headers: { 'Content-Range': 'bytes 0-199/200' } }) : new Response(videoPlaylistBody));
assert.deepEqual([...(await hlsContext.hlsResources(masterPlaylist)).media], [...clearResources.media]);
assert.equal(fullRequests.length, 4);
playlistResponses.set(variantPlaylist, new Response(videoPlaylistBody, { status: 206, headers: { 'Content-Range': 'bytes 0-199/200' } }));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /仅返回了部分内容/);
playlistResponses.set(variantPlaylist, new Response(videoPlaylistBody, { status: 206,
  headers: { 'Content-Range': `bytes 0-${videoPlaylistBody.length - 1}/${videoPlaylistBody.length}` } }));
assert.deepEqual([...(await hlsContext.hlsResources(masterPlaylist)).media], [...clearResources.media]);
playlistResponses.delete(variantPlaylist);
const signedAddress = `${hlsOrigin}/video/one.ts?sig=a%2Fb&part=1`;
const signedRule = await hlsContext.makeMediaRule(1, new URL(domain), signedAddress);
assert.equal(signedRule.condition.urlFilter, `|${signedAddress}|`);
assert.equal(signedRule.condition.isUrlFilterCaseSensitive, true);
const literalOperator = `${hlsOrigin}/video/one.ts?sig=ab*cd`;
const operatorRule = await hlsContext.makeMediaRule(1, new URL(domain), literalOperator);
const operatorFilter = new RegExp(operatorRule.condition.regexFilter);
assert.equal(operatorFilter.test(literalOperator), true);
assert.equal(operatorFilter.test(literalOperator.replace('*', 'xx')), false);
playlists.set(variantPlaylist, videoPlaylistBody.replace('#EXT-X-ENDLIST', ''));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /清单仍在更新/);
const keyUrl = 'https://keys.example/enc.key?token=k';
const aesPlaylistBody = videoPlaylistBody.replace('#EXTINF', `#EXT-X-KEY:METHOD=AES-128,URI="${keyUrl}"\n#EXTINF`);
playlists.set(variantPlaylist, aesPlaylistBody);
const aesResources = await hlsContext.hlsResources(masterPlaylist);
assert.deepEqual([...aesResources.keys], [keyUrl]);
assert.deepEqual([...aesResources.media], [...clearResources.media]);
assert.ok(!manifestRequests.includes(keyUrl));
const sameCdnKey = `${hlsOrigin}/enc.key?token=k`;
const keyRule = structuredClone(await hlsContext.makeMediaRule(1, new URL(domain), sameCdnKey, { keyMatch: { evidence: 'length' } }));
assert.equal(keyRule.condition.urlFilter, `|${sameCdnKey}|`);
assert.deepEqual(keyRule.condition.tabIds, [1]);
assert.deepEqual(keyRule.condition.resourceTypes, ['media']);
assert.deepEqual(keyRule.action.responseHeaders, [{ header: 'access-control-allow-origin', operation: 'set', value: domain }]);
assert.deepEqual(keyRule.condition.responseHeaders, [{ header: 'content-length', values: ['16'] }]);
assert.deepEqual(keyRule.condition.excludedResponseHeaders, [
  { header: 'access-control-allow-origin' }, { header: 'access-control-allow-credentials' }, { header: 'location' },
  { header: 'content-length', excludedValues: ['16'] },
  { header: 'content-range', excludedValues: ['bytes 0-15/16'] },
  { header: 'content-type', excludedValues: ['application/octet-stream', 'binary/octet-stream', 'application/binary', 'text/plain',
    'application/vnd.apple.keynote']
    .flatMap(type => [type, type + ';*', type + ' ;*', type + '\t;*']) },
]);
playlists.set(variantPlaylist, aesPlaylistBody.replace(keyUrl, 'one.m4s?token=1'));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /媒体与密钥声明使用了同一个地址/);
playlists.set(variantPlaylist, aesPlaylistBody.replace(keyUrl, 'one.m4s?token=1#key'));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /媒体与密钥声明使用了同一个地址/);
playlists.set(variantPlaylist, aesPlaylistBody.replace(keyUrl, 'one.m4s?token=2#key')
  .replace('one.m4s?token=1', 'one.m4s?token=1%23sig#segment'));
const fragmentResources = await hlsContext.hlsResources(masterPlaylist);
assert.ok(fragmentResources.keys.has(hlsOrigin + '/video/one.m4s?token=2#key'));
assert.ok(fragmentResources.media.has(hlsOrigin + '/video/one.m4s?token=1%23sig#segment'));
playlists.set(variantPlaylist, aesPlaylistBody.replace('AES-128', 'SAMPLE-AES'));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /不支持的加密方式/);
playlists.set(variantPlaylist, videoPlaylistBody.replace('one.m4s', 'https://another.example/one.m4s'));
const mixedResources = await hlsContext.hlsResources(masterPlaylist);
assert.equal(mixedResources.media.size, clearResources.media.size - 1);
assert.ok([...mixedResources.media].every(url => new URL(url).origin === hlsOrigin));
const foreignChild = 'https://another.example/child.m3u8?sig=private';
const childSite = 'https://another.example/*';
const keySite = 'https://keys.example/*';
const permissionsForRetry = new Set(grantedHlsSites);
const recoveryLoopback = worker(true, [], { document: recovery }, [], probeHost, 'prompt', async () => 'reachable');
await recoveryLoopback.send('follow')({ requestLoopback: true });
await recoveryLoopback.detectAgain();
assert.ok(recoveryLoopback.messages.some(message => message.type === 'webvfg-frame-request-loopback'));
assert.ok(!recoveryLoopback.messages.some(message => message.type === 'webvfg-frame-patch-cors'));
assert.ok(!recoveryLoopback.nativeActions.includes('start'));
await recoveryLoopback.send('stop')();
const recoveryWorker = worker(permissionsForRetry, [], { document: recovery });
await recoveryWorker.send('follow')();
assert.ok(!recoveryWorker.messages.some(message => message.type === 'webvfg-frame-patch-cors'));
assert.ok(!recoveryWorker.nativeActions.includes('start'));
await recoveryWorker.send('patch-cors')({ documentId: 'document', video: recovery.patchVideo, mediaSite: hlsOrigin + '/*' });
assert.equal(recoveryWorker.messages.filter(message => message.type === 'webvfg-frame-patch-cors').length, 1);
assert.ok(!recoveryWorker.nativeActions.includes('start'));
await recoveryWorker.send('stop')();
for (const resume of ['manual', 'grant']) {
  const allowed = new Set(permissionsForRetry);
  const changes = [];
  let failures = resume === 'manual' ? 4 : 2;
  const views = { document: { ...recovery }, updateRules({ removeRuleIds, addRules }) {
    if (addRules) changes.push(['install', addRules[0].id]);
    if (removeRuleIds?.length) {
      changes.push(['remove', ...removeRuleIds]);
      if (failures-- > 0) throw Error('temporary deletion failure');
    }
  } };
  const retry = worker(allowed, [], views);
  const request = { documentId: 'document', video: recovery.patchVideo, mediaSite: hlsOrigin + '/*' };
  await retry.send('follow')();
  await retry.send('patch-cors')(request);
  await retry.send('patch-cors')(request);
  assert.equal(changes.length, 1);
  const oldId = changes[0][1];
  await retry.changePermission(false);
  assert.equal(changes.length, 3);
  if (resume === 'manual') {
    await assert.rejects(retry.send('patch-cors')(request), /Chrome 未能清除上次的媒体规则/);
    await retry.send('patch-cors')(request);
  } else {
    views.document.hlsPermission = { kind: 'key', site: keySite };
    allowed.add(keySite);
    await retry.changePermission(true);
    await retry.detectAgain();
  }
  const patches = retry.messages.filter(message => message.type === 'webvfg-frame-patch-cors');
  assert.equal(patches.length, 2, resume);
  assert.notEqual(patches[0].ruleToken, patches[1].ruleToken);
  assert.equal(retry.messages.filter(message => message.type === 'webvfg-frame-unpatch-cors').length, 1);
  assert.deepEqual(changes.slice(1, -1), Array(resume === 'manual' ? 5 : 3).fill(['remove', oldId]));
  assert.equal(changes.at(-1)[0], 'install');
  await retry.send('stop')();
}
const pendingVideo = { corsFailed: true, patchVideo: 'selected', patchAddress: masterPlaylist,
  hlsPermission: { kind: 'playlist', site: childSite } };
const largeBlocked = videoPage(3840, 2160, false, { inspect: () => pendingVideo, pending: () => false });
largeBlocked.addVideo(640, 360, true);
await largeBlocked.inspect();
largeBlocked.frames(30);
assert.equal((await largeBlocked.inspect()).patchVideo, 'selected');
const multiFrame = worker(true, [{ frameId: 1, documentId: 'small', url: domain + '/embed' }], {
  document: { score: 10000, waiting: true }, small: { ...pendingVideo, score: 1000 },
});
assert.equal((await multiFrame.send('inspect')()).documentId, 'small');
const pendingPlayer = videoPage(1920, 1080, true, {
  inspect: () => pendingVideo, pending: () => false, retryPatched: () => true,
});
await pendingPlayer.inspect();
pendingPlayer.frames(30);
assert.equal((await pendingPlayer.inspect()).hlsPermission.site, childSite);
assert.equal(await pendingPlayer.patch('replaced'), false);
assert.equal(await pendingPlayer.patch('selected'), true);
pendingPlayer.seek();
assert.equal((await pendingPlayer.patch('selected', masterPlaylist)).waiting, true);
assert.equal(await pendingPlayer.patch('selected', variantPlaylist), false);
assert.equal(await pendingPlayer.patch('other', masterPlaylist), false);
pendingPlayer.frames(30);
assert.equal(await pendingPlayer.patch('selected', masterPlaylist), true);
const autoVideo = { ...pendingVideo, hlsPermission: undefined, autoPatch: true };
const failedLarge = { ...autoVideo, patchVideo: 'previously-failed', autoPatch: false };
const patchCandidates = videoPage(1920, 1080, true, {
  inspect: video => video.videoWidth === 1920 ? failedLarge : autoVideo, pending: () => false,
});
patchCandidates.addVideo(640, 360, true);
await patchCandidates.inspect();
patchCandidates.frames(30);
assert.equal((await patchCandidates.inspect()).patchVideo, autoVideo.patchVideo);
const patchFrames = worker(true, [{ frameId: 1, documentId: 'small', url: domain + '/embed' }], {
  document: { ...failedLarge, score: 10000 }, small: { ...autoVideo, score: 1000 },
});
assert.equal((await patchFrames.send('inspect')()).documentId, 'small');
for (const scenario of ['resume', 'twice', 'revoke', 'change', 'manual', 'expired', 'stop', 'navigation']) {
  let tries = 0;
  const views = { document: scenario === 'manual' ? { ...autoVideo, autoPatch: false } : autoVideo,
    patch: () => ++tries === 1 || scenario === 'twice' ? { waiting: true, status: 'wait' } : true };
  const deferred = worker(true, [], views);
  await deferred.send('follow')();
  if (scenario === 'manual') {
    await deferred.send('patch-cors')({ documentId: 'document', video: 'selected', mediaSite: hlsOrigin + '/*' });
  }
  assert.ok(deferred.messages.some(message => message.type === 'webvfg-frame-unpatch-cors'));
  if (scenario === 'revoke') await deferred.changePermission(false);
  if (scenario === 'change') views.document = { ...autoVideo, autoPatch: false, patchVideo: 'new' };
  if (scenario === 'expired') deferred.advance(15001);
  if (scenario === 'stop') await deferred.send('stop')();
  if (scenario === 'navigation') {
    deferred.frames[0].documentId = 'next';
    views.next = { ...autoVideo, autoPatch: false };
  }
  await deferred.detectAgain();
  await deferred.detectAgain();
  assert.equal(tries, ['resume', 'twice', 'manual'].includes(scenario) ? 2 : 1, scenario);
  await deferred.send('stop')();
}
const retryWorker = worker(permissionsForRetry, [], { document: pendingVideo });
await retryWorker.send('follow')();
const inspected = await retryWorker.send('inspect')();
assert.equal(inspected.hlsPermission.site, childSite);
assert.equal(inspected.patchAddress, undefined);
const retryMessage = { documentId: 'document', video: 'selected', mediaSite: hlsOrigin + '/*', hlsSite: childSite };
await assert.rejects(retryWorker.send('patch-cors')(retryMessage));
permissionsForRetry.add(childSite);
await assert.rejects(retryWorker.send('patch-cors')({ ...retryMessage, video: 'other' }));
await assert.rejects(retryWorker.send('patch-cors')({ ...retryMessage, hlsSite: keySite }));
const countPatches = () => retryWorker.messages.filter(message => message.type === 'webvfg-frame-patch-cors').length;
assert.equal(countPatches(), 0);
await retryWorker.changePermission(true);
assert.equal(countPatches(), 1);
await retryWorker.send('patch-cors')(retryMessage);
assert.equal(countPatches(), 1);
permissionsForRetry.delete(childSite);
await retryWorker.changePermission(false);
assert.ok(retryWorker.messages.some(message => message.type === 'webvfg-frame-unpatch-cors'));
await retryWorker.send('stop')();
// A host prompt can close the popup while an originally failed player waits for a redirect grant.
const waitingForRedirect = worker(permissionsForRetry, [], { document: {
  ...recovery, patchMode: 'use-credentials', hlsPermission: { kind: 'credentialedRedirect', site: childSite },
} });
await waitingForRedirect.send('follow')();
const redirectAttempts = () => waitingForRedirect.messages.filter(message => message.type === 'webvfg-frame-patch-cors');
assert.equal(redirectAttempts().length, 0);
permissionsForRetry.add(childSite);
await waitingForRedirect.changePermission(true);
await waitingForRedirect.detectAgain();
assert.equal(redirectAttempts().length, 1);
assert.equal(redirectAttempts()[0].address, brokenUrl);
assert.ok(!waitingForRedirect.nativeActions.includes('start'));
permissionsForRetry.delete(childSite);
await waitingForRedirect.changePermission(false);
assert.ok(waitingForRedirect.messages.some(message => message.type === 'webvfg-frame-unpatch-cors'));
await waitingForRedirect.send('stop')();

const variant = url => '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=640000\n' + url;
playlists.set(variantPlaylist, variant('https://*.example/child.m3u8'));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /无法精确匹配/);
playlists.set(variantPlaylist, variant(foreignChild));
playlists.set(foreignChild, aesPlaylistBody);

const hlsSender = { tab, documentId: 'player' };
await hlsContext.patchMediaCors(tab.id, { ...recovery, origin: domain, frameId: 0, documentId: 'player' });
const successfulProbe = () => hlsContext.mediaProbeResult({
  mode: 'anonymous', stage: 'ok', ruleToken: mediaEvents.token,
}, hlsSender);
grantedHlsSites.delete(hlsOrigin + '/*');
const revokedProbe = await successfulProbe();
assert.equal(revokedProbe.confirmed, false);
assert.match(revokedProbe.detail, /未授予/);
grantedHlsSites.add(hlsOrigin + '/*');
const navigation = hlsContext.chrome.webNavigation;
const currentFrame = navigation.getFrame;
navigation.getFrame = async () => ({ documentId: 'replacement' });
await hlsContext.patchMediaCors(tab.id, { ...recovery, origin: domain, frameId: 0, documentId: 'player' });
assert.match((await successfulProbe()).detail, /无法检查当前播放器/);
navigation.getFrame = currentFrame;
await hlsContext.patchMediaCors(tab.id, { ...recovery, origin: domain, frameId: 0, documentId: 'player' });
assert.equal((await successfulProbe()).confirmed, true);
assert.equal((await successfulProbe()).confirmed, undefined);
await hlsContext.removeMediaRule(tab.id);
const hlsRequest = { tabId: tab.id, documentId: 'player', type: 'media', method: 'GET', initiator: domain };
const dispatchTarget = { origin: domain, patchAddress: masterPlaylist, frameId: 0, documentId: 'player' };
const dispatch = hlsContext.chrome.tabs.sendMessage;
await hlsContext.patchMediaCors(tab.id, { ...dispatchTarget, patchAddress: masterPlaylist + '#t=1' });
assert.equal(installedMediaRules[0].condition.urlFilter, '|' + masterPlaylist + '#t=1|');
await hlsContext.removeMediaRule(tab.id);
for (const [response, reason] of [[false, /当前视频已变化/], [undefined, /无法检查当前播放器/]]) {
  hlsContext.chrome.tabs.sendMessage = async () => {
    if (response === undefined) throw Error('disconnected');
    return response;
  };
  await assert.rejects(hlsContext.patchMediaCors(tab.id, dispatchTarget), reason);
  assert.equal(installedMediaRules.length, 0);
}
hlsContext.chrome.tabs.sendMessage = dispatch;
const dnr = hlsContext.chrome.declarativeNetRequest;
const updateRules = dnr.updateSessionRules;
dnr.updateSessionRules = async () => { throw Error('secret URL'); };
await assert.rejects(hlsContext.patchMediaCors(tab.id, dispatchTarget), /^Error: Chrome 未能建立媒体精确规则。$/);
dnr.updateSessionRules = updateRules;
const reportProbe = () => hlsContext.mediaProbeResult({
  stage: 'load', mediaError: 4, mode: 'anonymous', ruleToken: mediaEvents.token,
}, hlsSender);
async function startHlsProbe(type = 'application/vnd.apple.mpegurl') {
  await hlsContext.patchMediaCors(tab.id, { origin: domain, patchAddress: masterPlaylist, frameId: 0, documentId: 'player' });
  mediaEvents.headers({ ...hlsRequest, url: masterPlaylist, statusCode: 200 });
  mediaEvents.started({ ...hlsRequest, url: masterPlaylist, statusCode: 200, responseHeaders: [
    { name: 'Access-Control-Allow-Origin', value: domain }, { name: 'Content-Type', value: type },
  ] });
}

const localEntry = domain + '/watch/entry.m3u8';
const startLocal = () => hlsContext.patchMediaCors(tab.id, { ...dispatchTarget, patchAddress: localEntry, failedHls: true });
const redirectMedia = (url, redirectUrl) => mediaEvents.redirect({ ...hlsRequest, url, redirectUrl, statusCode: 302 });
await startLocal();
assert.equal(installedMediaRules.length, 0);
mediaEvents.started({ ...hlsRequest, url: localEntry, statusCode: 200 });
playlists.set(localEntry, '#EXTM3U\n#EXTINF:2,\nlocal.ts\n#EXTINF:2,\n' + hlsOrigin + '/clip.ts\n#EXT-X-ENDLIST');
assert.ok((await reportProbe()).retryWithPlaylist);
assert.deepEqual(installedMediaRules.map(entry => entry.condition.urlFilter), ['|' + hlsOrigin + '/clip.ts|']);
assert.ok((await successfulProbe()).confirmed);
await startLocal();
redirectMedia(localEntry, foreignChild);
const redirectPermission = await reportProbe();
assert.deepEqual(structuredClone(redirectPermission.hlsPermission), { site: childSite, kind: 'redirect' });
assert.ok(!JSON.stringify(redirectPermission).includes('sig='));
assert.equal(installedMediaRules.length, 0);
await startLocal();
redirectMedia(localEntry, variantPlaylist);
assert.ok((await reportProbe()).retryWithPlaylist);
assert.equal(installedMediaRules[0].condition.urlFilter, '|' + variantPlaylist + '|');
redirectMedia(localEntry, masterPlaylist);
assert.ok(!(await successfulProbe()).confirmed);
for (const destination of ['http://cdn.example/file', 'https://user@cdn.example/file', masterPlaylist, domain + '/player']) {
  await startHlsProbe();
  redirectMedia(masterPlaylist, destination);
  assert.match((await reportProbe()).detail, /302/);
  assert.equal(installedMediaRules.length, 1);
}
await startHlsProbe();
redirectMedia(masterPlaylist, foreignChild);
assert.equal((await reportProbe()).hlsPermission.site, childSite);
assert.equal(installedMediaRules.length, 1);
grantedHlsSites.add(childSite);
await startHlsProbe();
redirectMedia(masterPlaylist, foreignChild);
const firstRoute = await reportProbe();
assert.match(firstRoute.route, /^\/\.well-known\/web-vfg\/[a-f0-9-]{36}$/);
assert.ok(!JSON.stringify(firstRoute).includes('private'));
const redirects = () => installedMediaRules.filter(entry => entry.action.type === 'redirect');
assert.equal(redirects().length, 1);
const routeRule = redirects()[0];
assert.equal(routeRule.action.redirect.url, foreignChild);
assert.equal(routeRule.condition.urlFilter, '|' + domain + firstRoute.route + '|');
assert.deepEqual([...routeRule.condition.tabIds], [tab.id]);
assert.deepEqual([...routeRule.condition.resourceTypes], ['media']);
assert.deepEqual([...routeRule.condition.requestMethods], ['get']);
assert.deepEqual([...routeRule.condition.initiatorDomains], [new URL(domain).hostname]);
redirectMedia(foreignChild, variantPlaylist);
const secondRoute = await reportProbe();
assert.notEqual(secondRoute.route, firstRoute.route);
assert.equal(redirects().length, 1);
assert.equal(redirects()[0].action.redirect.url, variantPlaylist);
assert.ok(installedMediaRules.filter(entry => entry.action.type === 'modifyHeaders').every(entry =>
  entry.action.responseHeaders[0].value === domain));
redirectMedia(variantPlaylist, masterPlaylist);
assert.match((await reportProbe()).detail, /302/);
const blockedRedirect = (headers = [], statusCode = 302, initiator = domain) => mediaEvents.headers({
  ...hlsRequest, url: masterPlaylist, statusCode, initiator,
  responseHeaders: [{ name: 'Location', value: foreignChild }, ...headers],
});
for (const extra of [{ initiator: 'https://other.example' }, { method: 'POST' }, { statusCode: 304 }]) {
  await hlsContext.patchMediaCors(tab.id, dispatchTarget);
  mediaEvents.redirect({ ...hlsRequest, url: masterPlaylist, redirectUrl: foreignChild, statusCode: 302, ...extra });
  assert.equal((await reportProbe()).route, undefined);
  assert.equal(redirects().length, 0);
}
await startHlsProbe();
blockedRedirect();
assert.ok((await reportProbe()).route);
assert.equal(redirects().length, 1);
assert.equal((await successfulProbe()).confirmed, undefined); // No observed response from the destination.
for (const [headers, status, initiator] of [
  [[{ name: 'Location', value: variantPlaylist }]],
  [[{ name: 'Access-Control-Allow-Credentials', value: 'true' }]],
  [[{ name: 'Access-Control-Allow-Origin', value: 'https://other.example' }]],
  [[], 304], [[], 302, 'https://other.example'],
]) {
  await startHlsProbe();
  blockedRedirect(headers, status, initiator);
  assert.equal((await reportProbe()).route, undefined);
  assert.equal(redirects().length, 0);
}
grantedHlsSites.delete(childSite);
const credentialedTarget = { ...dispatchTarget, patchMode: 'use-credentials', patchAddress: brokenUrl, failedHls: true };
const credentialedResult = (stage = 'load') => hlsContext.mediaProbeResult({
  stage, mode: 'use-credentials', ruleToken: mediaEvents.token, mediaError: stage === 'ok' ? undefined : 4,
}, hlsSender);
await hlsContext.patchMediaCors(tab.id, credentialedTarget);
assert.deepEqual(structuredClone(installedMediaRules[0].condition.responseHeaders),
  [{ header: 'access-control-allow-credentials', values: ['true'] }]);
assert.equal((await successfulProbe()).confirmed, undefined);
await hlsContext.patchMediaCors(tab.id, credentialedTarget);
redirectMedia(brokenUrl, foreignChild);
assert.match((await credentialedResult()).detail, /302/);
assert.equal(redirects().length, 0);
const allowCredentials = { name: 'Access-Control-Allow-Credentials', value: 'true' };
const allowPlayer = { name: 'Access-Control-Allow-Origin', value: domain };
const credentialedHop = (url, destination, headers = [allowCredentials], extra = {}) =>
  mediaEvents.headers({ ...hlsRequest, url, statusCode: 302, ...extra,
    responseHeaders: [{ name: 'Location', value: destination }, ...headers] });
const startCredentialedChain = async () => {
  await hlsContext.patchMediaCors(tab.id, credentialedTarget);
  credentialedHop(brokenUrl, foreignChild, [allowCredentials, allowPlayer]);
  redirectMedia(brokenUrl, foreignChild);
  return credentialedResult();
};
const destination = 'https://end.example/watch.mp4?sig=private';
const destinationSite = 'https://end.example/*';
const firstGrant = await startCredentialedChain();
assert.deepEqual(structuredClone(firstGrant.hlsPermission), { kind: 'credentialedRedirect', site: childSite });
assert.ok(!JSON.stringify(firstGrant).includes('private'));
assert.equal(redirects().length, 0);
grantedHlsSites.add(childSite);
assert.ok((await startCredentialedChain()).route);
credentialedHop(foreignChild, destination, [allowCredentials], { statusCode: 307 });
const secondGrant = await credentialedResult();
assert.deepEqual(structuredClone(secondGrant.hlsPermission), { kind: 'credentialedRedirect', site: destinationSite });
assert.ok(!JSON.stringify(secondGrant).includes('private'));
assert.ok(!installedMediaRules.some(rule => JSON.stringify(rule).includes('end.example')));
grantedHlsSites.add(destinationSite);
for (const headers of [[], [allowCredentials, allowCredentials], [{ ...allowCredentials, value: 'false' }],
  [allowCredentials, allowPlayer, allowPlayer], [allowCredentials, { name: 'Location', value: destination }],
  ...['*', 'null', 'https://other.example'].map(value => [allowCredentials, { ...allowPlayer, value }])]) {
  await hlsContext.patchMediaCors(tab.id, credentialedTarget);
  credentialedHop(brokenUrl, foreignChild, headers);
  redirectMedia(brokenUrl, foreignChild);
  assert.equal((await credentialedResult()).route, undefined);
  assert.equal(redirects().length, 0);
}
await hlsContext.patchMediaCors(tab.id, credentialedTarget);
credentialedHop(brokenUrl, foreignChild);
redirectMedia(brokenUrl, destination);
assert.equal((await credentialedResult()).route, undefined);
const startSecondHop = async () => {
  const first = await startCredentialedChain();
  assert.ok(first.route);
  credentialedHop(foreignChild, destination);
  const second = await credentialedResult();
  assert.ok(second.route && second.route !== first.route);
  assert.equal(redirects().length, 1);
  assert.equal(redirects()[0].action.redirect.url, destination);
  assert.ok(installedMediaRules.filter(rule => rule.action.type === 'modifyHeaders').every(rule =>
    rule.condition.responseHeaders[0].header === 'access-control-allow-credentials' &&
    rule.action.responseHeaders.length === 1 && rule.action.responseHeaders[0].value === domain));
};
const startedDestination = (responseHeaders = [allowCredentials, allowPlayer]) => mediaEvents.started({
  ...hlsRequest, url: destination, statusCode: 206, responseHeaders,
});
for (const headers of [[], [allowPlayer], [allowCredentials], [allowCredentials, { ...allowPlayer, value: '*' }]]) {
  await startSecondHop();
  startedDestination(headers);
  assert.ok(!(await credentialedResult('ok')).confirmed);
}
await startSecondHop();
startedDestination();
assert.ok(!(await successfulProbe()).confirmed); // The anonymous mode cannot confirm this chain.
await startSecondHop();
startedDestination();
grantedHlsSites.delete(childSite);
assert.ok(!(await credentialedResult('ok')).confirmed);
grantedHlsSites.add(childSite);
await startSecondHop();
startedDestination();
assert.ok((await credentialedResult('ok')).confirmed);
await hlsContext.removeMediaRule(tab.id);
assert.equal(installedMediaRules.length, 0);
grantedHlsSites.delete(childSite);
grantedHlsSites.delete(destinationSite);
await hlsContext.patchMediaCors(tab.id, credentialedTarget);
mediaEvents.headers({ ...hlsRequest, url: brokenUrl, statusCode: 200 });
mediaEvents.started({ ...hlsRequest, url: brokenUrl, statusCode: 200,
  responseHeaders: [{ name: 'Access-Control-Allow-Origin', value: domain }] });
const beforeMissingCredentials = manifestRequests.length;
assert.match((await credentialedResult()).detail, /未明确允许凭据/);
assert.equal(manifestRequests.length, beforeMissingCredentials);
await hlsContext.patchMediaCors(tab.id, credentialedTarget);
mediaEvents.headers({ ...hlsRequest, url: brokenUrl, statusCode: 200,
  responseHeaders: [{ name: 'Access-Control-Allow-Credentials', value: 'true' }] });
mediaEvents.started({ ...hlsRequest, url: brokenUrl, statusCode: 200,
  responseHeaders: [{ name: 'Access-Control-Allow-Origin', value: domain }] });
playlists.set(brokenUrl, videoPlaylistBody);
playlistResponses.set(brokenUrl, new Response(null, { status: 401 }));
let pageMode;
hlsContext.chrome.scripting = { executeScript: async ({ args }) => {
  pageMode = args.at(-1);
  return [{ result: { text: videoPlaylistBody } }];
} };
assert.ok((await credentialedResult()).retryWithPlaylist);
assert.equal(pageMode, 'include');
assert.equal(installedMediaRules.length, 3);
assert.ok(installedMediaRules.every(({ condition, action }) => condition.responseHeaders[0].header === 'access-control-allow-credentials' &&
  action.responseHeaders.length === 1 && action.responseHeaders[0].header === 'access-control-allow-origin'));
assert.ok((await credentialedResult('ok')).confirmed);
playlistResponses.delete(brokenUrl);
await startHlsProbe();
let hop = masterPlaylist;
for (let i = 1; i <= 4; i++) {
  const target = hlsOrigin + '/hop-' + i;
  redirectMedia(hop, target);
  assert.equal(!!(await reportProbe()).retryWithPlaylist, i <= 3);
  hop = target;
}
await hlsContext.removeMediaRule(tab.id);
assert.equal(installedMediaRules.length, 0);

// Simulate successive live windows, then an ENDLIST, cancellation, lost access and a late response.
let refresh;
const liveBody = (id, ended = false) => '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n' + id + '.ts\n' +
  (ended ? '#EXT-X-ENDLIST' : '');
const liveStart = async () => {
  playlistResponses.set(masterPlaylist, new Response(liveBody(0)));
  await startHlsProbe();
  assert.ok((await reportProbe()).retryWithPlaylist);
  hlsContext.setTimeout = (callback, ms) => {
    assert.ok(ms > 0 && ms <= 10000);
    refresh = callback;
    return 42;
  };
  assert.ok((await successfulProbe()).confirmed);
  assert.ok(refresh);
};
const tick = async () => {
  const run = refresh;
  refresh = undefined;
  await run();
};
await liveStart();
for (const id of [1, 1, 2, 3]) {
  playlistResponses.set(masterPlaylist, new Response(liveBody(id, id === 3)));
  await tick();
  assert.deepEqual(installedMediaRules.map(rule => rule.condition.urlFilter), [
    '|' + masterPlaylist + '|', '|' + hlsOrigin + '/' + (id - 1) + '.ts|', '|' + hlsOrigin + '/' + id + '.ts|',
  ]);
}
assert.equal(refresh, undefined);
await liveStart();
const late = Promise.withResolvers(), startedRead = Promise.withResolvers();
playlistResponses.set(masterPlaylist, () => { startedRead.resolve(); return late.promise; });
const refreshing = tick();
await startedRead.promise;
await hlsContext.removeMediaRule(tab.id);
late.resolve(new Response(liveBody(1)));
await refreshing;
assert.equal(installedMediaRules.length, 0);
assert.equal(refresh, undefined);
for (const failures of [1, 2]) {
  await liveStart();
  const ruleIds = installedMediaRules.map(rule => rule.id);
  const ruleToken = mediaEvents.token;
  const removals = [], restores = [];
  const sendMessage = hlsContext.chrome.tabs.sendMessage;
  dnr.updateSessionRules = async mutation => {
    removals.push(Array.from(mutation.removeRuleIds ?? []));
    if (removals.length <= failures) throw Error('Injected session rule deletion failure');
    return updateRules(mutation);
  };
  hlsContext.chrome.tabs.sendMessage = async (tabId, message, target) => {
    if (message.type === 'webvfg-frame-unpatch-cors') restores.push({ tabId, message, target });
    return sendMessage(tabId, message, target);
  };
  try {
    playlistResponses.set(masterPlaylist, new Response('not a playlist'));
    await tick();
    assert.deepEqual(removals, [ruleIds, ruleIds]);
    assert.equal(refresh, undefined);
    assert.equal(restores.length, 1);
    assert.equal(restores[0].tabId, tab.id);
    assert.equal(restores[0].target.documentId, 'player');
    assert.equal(restores[0].message.ruleToken, ruleToken);
    assert.ok(restores[0].message.failure);
    if (failures === 2) {
      assert.deepEqual(installedMediaRules.map(rule => rule.id), ruleIds);
      await hlsContext.removeMediaRule(tab.id, true);
      assert.deepEqual(removals, [ruleIds, ruleIds, ruleIds]);
      assert.equal(restores.length, 1);
    }
    assert.equal(installedMediaRules.length, 0);
  } finally {
    dnr.updateSessionRules = updateRules;
    hlsContext.chrome.tabs.sendMessage = sendMessage;
  }
}
await liveStart();
grantedHlsSites.delete(hlsOrigin + '/*');
const beforeRevoke = manifestRequests.length;
await tick();
assert.equal(manifestRequests.length, beforeRevoke);
assert.equal(installedMediaRules.length, 0);
grantedHlsSites.add(hlsOrigin + '/*');
const liveKey = (id, key) => liveBody(id).replace('#EXTINF', '#EXT-X-KEY:METHOD=AES-128,URI="' + key + '"\n#EXTINF');
for (const conflict of [liveKey(3, '1.ts#key'), liveBody('first')]) {
  await liveStart();
  for (const [id, key] of [[1, 'next.key'], [2, 'first.ts#key']]) {
    playlistResponses.set(masterPlaylist, new Response(liveKey(id, key)));
    await tick();
    assert.equal(installedMediaRules.length, 3);
    assert.ok(!installedMediaRules.some(rule => rule.condition.urlFilter.includes(key)));
  }
  playlistResponses.set(masterPlaylist, new Response(conflict));
  await tick();
  assert.equal(installedMediaRules.length, 0);
  assert.equal(refresh, undefined);
}
playlistResponses.set(masterPlaylist, new Response(liveKey(1, sameCdnKey)));
await startHlsProbe();
assert.ok((await reportProbe()).retryWithPlaylist);
failedKey(sameCdnKey, { 'Content-Type': 'application/octet-stream' });
assert.ok((await reportProbe()).retryWithPlaylist);
assert.ok((await successfulProbe()).confirmed);
playlistResponses.set(masterPlaylist, new Response(liveKey(2, 'new.key')));
await tick();
assert.equal(installedMediaRules.length, 0);
assert.equal(refresh, undefined);
hlsContext.setTimeout = setTimeout;
playlistResponses.delete(masterPlaylist);

function failedKey(url, headers, statusCode = 200, requestId = 'key') {
  mediaEvents.headers({ ...hlsRequest, url, statusCode, requestId,
    responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })) });
  mediaEvents.failed({ ...hlsRequest, url, requestId: 'key', error: 'net::ERR_FAILED' });
}
const keyHeaders = { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': '16' };
playlistResponses.set(masterPlaylist, new Response(null, { status: 403 }));
hlsContext.chrome.scripting = { executeScript: async options => {
  assert.equal(options.world, 'ISOLATED');
  assert.equal(options.args[0], masterPlaylist);
  const xhr = installedMediaRules.filter(rule => rule.condition.resourceTypes[0] === 'xmlhttprequest');
  assert.equal(xhr.length, 2);
  for (const rule of xhr) assert.ok(rule.condition.responseHeaders[0].values.every(value => value.includes('mpegurl')));
  return [{ result: { text: videoPlaylistBody } }];
} };
await startHlsProbe('text/plain');
assert.ok((await reportProbe()).retryWithPlaylist);
assert.ok(installedMediaRules.every(rule => rule.condition.resourceTypes[0] === 'media'));
playlistResponses.delete(masterPlaylist);
const keynoteType = 'application/vnd.apple.keynote';
const keynoteHeaders = { 'Content-Type': keynoteType, 'Content-Length': '16', 'Content-Range': 'bytes 0-15/16' };
for (const scenario of ['delayed', 'mismatch', 'cancel', 'late', 'invalid']) {
  playlistResponses.set(masterPlaylist, new Response(aesPlaylistBody.replace(keyUrl, sameCdnKey)));
  await startHlsProbe();
  assert.ok((await reportProbe()).retryWithPlaylist);
  const before = installedMediaRules.length;
  const request = { ...hlsRequest, url: sameCdnKey, requestId: 'pending-key' };
  const headers = scenario === 'invalid' ? { ...keynoteHeaders, 'Content-Length': '17' } : keynoteHeaders;
  mediaEvents.headers({ ...request, statusCode: 206,
    responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })) });
  const pending = reportProbe();
  await new Promise(setImmediate);
  if (scenario === 'cancel') await hlsContext.removeMediaRule(tab.id);
  const failure = { ...request, error: 'net::ERR_FAILED' };
  if (scenario === 'late') await pending;
  mediaEvents.failed(scenario === 'mismatch' ? { ...failure, requestId: 'other' } : failure);
  const result = await pending;
  assert.equal(!!result.retryWithPlaylist, scenario === 'delayed', scenario);
  if (scenario === 'invalid') assert.match(result.detail, /Content-Length/);
  assert.equal(installedMediaRules.length, scenario === 'cancel' ? 0 : before + Number(scenario === 'delayed'));
  playlistResponses.delete(masterPlaylist);
}
for (const spacing of ['   ', '\t \t']) {
  await startHlsProbe();
  // Use a manifest that does not depend on the pending child permission.
  playlistResponses.set(masterPlaylist, new Response(aesPlaylistBody.replace(keyUrl, sameCdnKey)));
  assert.ok((await reportProbe()).retryWithPlaylist);
  failedKey(sameCdnKey, { ...keynoteHeaders, 'Content-Type': keynoteType + spacing + '; charset=binary' }, 206);
  assert.ok((await reportProbe()).retryWithPlaylist);
  const types = installedMediaRules.at(-1).condition.excludedResponseHeaders.find(item => item.header === 'content-type');
  assert.ok(types.excludedValues.includes(keynoteType + spacing + ';*'));
  playlistResponses.delete(masterPlaylist);
}
for (const type of ['text/plain', 'application/octet-stream', '']) {
  playlistResponses.set(masterPlaylist, new Response('not a playlist'));
  await startHlsProbe(type);
  const failed = await reportProbe();
  assert.match(failed.detail, /MediaError 4/);
  assert.equal(installedMediaRules.length, 1);
  playlistResponses.set(masterPlaylist, new Response(videoPlaylistBody));
  await startHlsProbe(type);
  assert.ok((await reportProbe()).retryWithPlaylist);
  assert.equal(installedMediaRules.length, 3);
  playlistResponses.delete(masterPlaylist);
}
await startHlsProbe();
const needChild = await reportProbe();
assert.deepEqual(structuredClone(needChild.hlsPermission), { site: childSite, kind: 'playlist' });
assert.match(needChild.detail, /another\.example.*子清单/);
assert.ok(!JSON.stringify(needChild).includes('sig='));
assert.ok(!manifestRequests.includes(foreignChild));
assert.equal(installedMediaRules.length, 1);
grantedHlsSites.add(childSite);
await startHlsProbe();
assert.ok((await reportProbe()).retryWithPlaylist);
assert.ok(manifestRequests.includes(foreignChild));
for (const address of [foreignChild, 'https://another.example/init.mp4?token=i', 'https://another.example/one.m4s?token=1']) {
  assert.ok(installedMediaRules.some(rule => rule.condition.urlFilter === `|${address}|`));
}
// An independent key that already works with native CORS needs no additional access.
const nativeKey = await hlsContext.mediaProbeResult({ stage: 'ok', mode: 'anonymous', ruleToken: mediaEvents.token }, hlsSender);
assert.equal(nativeKey.hlsPermission, undefined);
assert.equal(nativeKey.detail, '');
for (const observed of [false, true]) {
  await startHlsProbe();
  assert.ok((await reportProbe()).retryWithPlaylist);
  if (observed) failedKey(keyUrl, keyHeaders);
  const needKey = await reportProbe();
  assert.deepEqual(structuredClone(needKey.hlsPermission), { site: keySite, kind: 'key' });
  assert.ok(!JSON.stringify(needKey).includes('token='));
  assert.ok(!installedMediaRules.some(rule => rule.condition.urlFilter.includes('keys.example')));
}
grantedHlsSites.add(keySite);
await startHlsProbe();
assert.ok((await reportProbe()).retryWithPlaylist);
failedKey(keyUrl, keyHeaders);
assert.ok((await reportProbe()).retryWithPlaylist);
const externalKeyRule = installedMediaRules.at(-1);
assert.equal(externalKeyRule.condition.urlFilter, `|${keyUrl}|`);
assert.deepEqual([...externalKeyRule.condition.resourceTypes], ['media']);
assert.equal(externalKeyRule.action.responseHeaders[0].value, domain);
assert.ok(!manifestRequests.includes(keyUrl));
await hlsContext.removeMediaRule(tab.id);
assert.equal(installedMediaRules.length, 0);
const segmentSite = 'https://segments.example/*';
const externalSegments = ['init.mp4', 'seg.ts?part=1', 'seg.ts?part=2'].map(path => 'https://segments.example/' + path);
playlists.set(variantPlaylist, '#EXTM3U\n#EXT-X-MAP:URI="' + externalSegments[0] + '"\n' +
  externalSegments.slice(1).map(url => '#EXTINF:2,\n' + url + '\n').join('') + '#EXT-X-ENDLIST\n');
await startHlsProbe();
assert.ok((await reportProbe()).retryWithPlaylist);
assert.ok(!installedMediaRules.some(rule => rule.condition.urlFilter.includes('segments.example')));
assert.equal((await successfulProbe()).detail, '');
await startHlsProbe();
assert.ok((await reportProbe()).retryWithPlaylist);
const needSegments = await reportProbe();
assert.deepEqual(structuredClone(needSegments.hlsPermission), { site: segmentSite, kind: 'segment' });
assert.ok(!JSON.stringify(needSegments).includes('part='));
grantedHlsSites.add(segmentSite);
await startHlsProbe();
assert.ok((await reportProbe()).retryWithPlaylist);
assert.deepEqual(installedMediaRules.filter(rule => rule.condition.urlFilter.includes('segments.example'))
  .map(rule => rule.condition.urlFilter), externalSegments.map(address => `|${address}|`));
assert.ok(externalSegments.every(url => !manifestRequests.includes(url)));
mediaEvents.headers({ ...hlsRequest, url: externalSegments[1], statusCode: 403 });
assert.match((await reportProbe()).detail, /分片.*HTTP 403/);
await hlsContext.removeMediaRule(tab.id);
grantedHlsSites.delete(segmentSite);
assert.equal(installedMediaRules.length, 0);
const rotatingKeys = Array.from({ length: 4 }, (_, index) => sameCdnKey + index);
playlists.set(variantPlaylist, videoPlaylistBody.replace('#EXTINF', [...rotatingKeys, keyUrl].map(url =>
  `#EXT-X-KEY:METHOD=AES-128,URI="${url}"`).join('\n') + '\n#EXTINF'));
await startHlsProbe();
assert.ok((await reportProbe()).retryWithPlaylist);
failedKey(sameCdnKey + 'undeclared', keynoteHeaders, 206);
assert.equal((await reportProbe()).retryWithPlaylist, undefined);
assert.equal(installedMediaRules.length, 1 + clearResources.media.size);
for (const type of ['application/x-iwork-keynote-sffkey', 'application/force-download', 'application/x-octet-stream',
  'application/x-custom-key', 'application/x-key']) {
  await startHlsProbe();
  assert.ok((await reportProbe()).retryWithPlaylist);
  failedKey(rotatingKeys[0], { ...keynoteHeaders, 'Content-Type': type.toUpperCase() + ' ; charset=binary' }, 206);
  assert.ok((await reportProbe()).retryWithPlaylist);
  const { condition } = installedMediaRules.at(-1);
  assert.equal(condition.responseHeaders[0].header, 'content-length');
  const types = condition.excludedResponseHeaders.find(item => item.header === 'content-type').excludedValues;
  assert.ok(types.includes(type + ' ;*'));
  assert.ok(types.every(pattern => pattern.startsWith(type)));
}
for (const [headers, status, match] of [
  [keynoteHeaders, 206, 'content-length'],
  [{ 'Content-Type': keynoteType, 'Content-Range': 'bytes 0-15/16' }, 206, 'content-range'],
  [{ 'Content-Type': keynoteType + '; charset=binary', 'Content-Length': '16' }, 200, 'content-length'],
]) {
  await startHlsProbe();
  assert.ok((await reportProbe()).retryWithPlaylist);
  failedKey(rotatingKeys[0], headers, status);
  assert.ok((await reportProbe()).retryWithPlaylist);
  const { condition } = installedMediaRules.at(-1);
  assert.equal(condition.urlFilter, `|${rotatingKeys[0]}|`);
  assert.equal(condition.responseHeaders[0].header, match);
  assert.ok(condition.excludedResponseHeaders.find(item => item.header === 'content-type').excludedValues.includes(keynoteType));
  assert.equal((await successfulProbe()).detail, '');
}
await startHlsProbe();
assert.ok((await reportProbe()).retryWithPlaylist);
for (const [index, headers, expectedHeader] of [
  [0, keyHeaders, 'content-length'],
  [1, { 'Content-Type': 'binary/octet-stream' }, 'content-type'],
  [2, { 'Content-Range': 'bytes 0-15/16' }, 'content-range'],
]) {
  failedKey(rotatingKeys[index], headers, index === 2 ? 206 : 200);
  assert.ok((await reportProbe()).retryWithPlaylist);
  const { condition } = installedMediaRules.at(-1);
  assert.equal(condition.urlFilter, `|${rotatingKeys[index]}|`);
  assert.equal(condition.responseHeaders[0].header, expectedHeader);
}
failedKey(rotatingKeys[3], keyHeaders);
assert.match((await reportProbe()).detail, /停止重试/);
for (const [url, headers, diagnostic, status, id] of [
  [keyUrl, keyHeaders, /HTTP 403/, 403],
  [rotatingKeys[0], { 'Content-Type': 'text/html', 'Content-Length': '16' }, /不符合补头条件/],
  [rotatingKeys[0], { 'Content-Type': 'application/octet-stream', 'Content-Length': '17' }, /Content-Length/],
  [rotatingKeys[0], { ...keyHeaders, 'content-length': '16' }, /重复声明/],
  [rotatingKeys[0], { ...keyHeaders, 'Content-Range': 'bytes 0-15/32' }, /Content-Range/, 206],
  [rotatingKeys[0], { ...keyHeaders, 'Access-Control-Allow-Credentials': 'true' }, /Access-Control-Allow-Credentials/],
  [rotatingKeys[0], { ...keyHeaders, Location: '/redirect' }, /Location/],
  [rotatingKeys[0], {}, /未声明二进制类型/],
  [rotatingKeys[0], { 'Content-Type': 'application/x-custom-key' }, /未声明二进制类型/],
  ...['application/json', 'application/x-javascript', 'application/x-*-key', 'application/x-key+xml'].map(type =>
    [rotatingKeys[0], { ...keyHeaders, 'Content-Type': type }, /Content-Type/]),
  [rotatingKeys[0], { 'Content-Type': keynoteType }, /未声明二进制类型/],
  [rotatingKeys[0], { 'Content-Type': keynoteType, 'Content-Length': '16' }, /Content-Range/, 206],
  [rotatingKeys[0], { ...keynoteHeaders, 'Content-Length': '17' }, /Content-Length/, 206],
  [rotatingKeys[0], { ...keynoteHeaders, 'Content-Range': 'bytes 0-15/20' }, /Content-Range/, 206],
  [rotatingKeys[0], { ...keynoteHeaders, 'Access-Control-Allow-Credentials': 'true' }, /Access-Control-Allow-Credentials/, 206],
  [rotatingKeys[0], { ...keyHeaders, 'Access-Control-Allow-Origin': domain }, /ERR_FAILED/],
  [rotatingKeys[0], keyHeaders, /ERR_FAILED/, 200, 'unrelated'],
  [rotatingKeys[0], {}, /HTTP 403/, 403],
]) {
  await startHlsProbe();
  assert.ok((await reportProbe()).retryWithPlaylist);
  failedKey(url, headers, status, id);
  assert.match((await reportProbe()).detail, diagnostic);
  assert.equal(installedMediaRules.length, 1 + clearResources.media.size);
}
await startHlsProbe();
assert.ok((await reportProbe()).retryWithPlaylist);
failedKey(rotatingKeys[0], { 'Content-Length': '16' });
assert.ok((await reportProbe()).retryWithPlaylist);
failedKey(rotatingKeys[0], keyHeaders);
assert.match((await reportProbe()).detail, /停止重试/);
assert.ok(rotatingKeys.every(url => !manifestRequests.includes(url)));

// Stop while waiting for the page. Late results must not install any more rules.
const injection = Promise.withResolvers();
const requested = Promise.withResolvers();
playlistResponses.set(masterPlaylist, new Response(null, { status: 403 }));
hlsContext.chrome.scripting = { executeScript: options => {
  requested.resolve(options);
  return injection.promise;
} };
await startHlsProbe();
const pendingProbe = reportProbe();
assert.equal((await requested.promise).world, 'ISOLATED');
assert.equal(installedMediaRules.length, 3);
await hlsContext.enqueue(() => hlsContext.removeMediaRule(tab.id));
assert.equal(installedMediaRules.length, 0);
injection.resolve([{ result: { text: playlists.get(masterPlaylist) } }]);
assert.equal((await pendingProbe).retryWithPlaylist, undefined);
assert.equal(installedMediaRules.length, 0);

// The worker must release the temporary XHR rules even if the page never replies.
hlsContext.chrome.scripting.executeScript = () => new Promise(() => {});
hlsContext.setTimeout = callback => setTimeout(callback, 0);
await startHlsProbe();
assert.match((await reportProbe()).detail, /页面重试时超时/);
assert.equal(installedMediaRules.length, 1);
assert.equal(installedMediaRules[0].condition.resourceTypes[0], 'media');
await hlsContext.removeMediaRule(tab.id);
hlsContext.setTimeout = setTimeout;
playlistResponses.delete(masterPlaylist);

// A slow background attempt still leaves time for the page and the other playlists.
let now = 0;
hlsContext.Date = { now: () => now };
const attemptLimits = [];
hlsContext.AbortSignal = { timeout(ms) {
  attemptLimits.push(ms);
  return AbortSignal.abort();
} };
playlistResponses.set(masterPlaylist, () => { now += 5000; throw Error('timeout'); });
const slowResources = await hlsContext.hlsResources(masterPlaylist, async (url, deadline) => {
  assert.equal(deadline, 10000);
  now = 9000;
  return { text: playlists.get(url) };
});
assert.equal(slowResources.media.size, clearResources.media.size);
assert.deepEqual(attemptLimits, [5000, 5000, 5000]);
playlistResponses.set(masterPlaylist, () => { now += 15000; throw Error('timeout'); });
await assert.rejects(hlsContext.hlsResources(masterPlaylist, () => assert.fail('budget exhausted')), /入口清单读取超时/);
hlsContext.Date = Date;
hlsContext.AbortSignal = AbortSignal;
playlistResponses.delete(masterPlaylist);

const variableMaster = hlsOrigin + '/variables.m3u8';
const variableChild = hlsOrigin + '/a/variant.m3u8';
const definition = '#EXT-X-DEFINE:NAME="dir",VALUE="a"';
const variableBody = '#EXTM3U\n#EXT-X-DEFINE:IMPORT="dir"\n#EXT-X-DEFINE:VALUE="b,c",NAME="stem"\n' +
  '#EXT-X-KEY:METHOD=AES-128,URI="{$dir}.key"\n#EXT-X-MAP:URI="{$dir}.mp4"\n' +
  '#EXTINF:1,\n{$stem}.ts?part={$dir}\n#EXT-X-ENDLIST';
playlists.set(variableMaster, '#EXTM3U\n' + definition + '\n#EXT-X-STREAM-INF:BANDWIDTH=500000\n{$dir}/variant.m3u8');
playlists.set(variableChild, variableBody);
const expanded = await hlsContext.hlsResources(variableMaster);
assert.deepEqual([...expanded.keys], [hlsOrigin + '/a/a.key']);
assert.deepEqual([...expanded.media], [variableChild, hlsOrigin + '/a/a.mp4', hlsOrigin + '/a/b,c.ts?part=a']);
for (const bad of [
  variableBody.replace('#EXT-X-DEFINE:IMPORT="dir"', ''),
  variableBody.replace('IMPORT="dir"', 'IMPORT="other"'),
  variableBody.replace('IMPORT="dir"', 'QUERYPARAM="dir"'),
  variableBody.replace('b,c', '{$stem}'),
  variableBody.replace('NAME="stem"', 'NAME="dir"'),
  variableBody.replace('b,c', '样'.repeat(100000)).replace('{$stem}', '{$stem}{$stem}'),
]) {
  playlists.set(variableChild, bad);
  await assert.rejects(hlsContext.hlsResources(variableMaster), /地址变量/);
}
playlists.set(variableChild, variableBody.replace('b,c', 'http://other.example/seg'));
await assert.rejects(hlsContext.hlsResources(variableMaster), /无法精确匹配/);
playlists.set(variableMaster, '#EXTM3U\n#EXT-X-DEFINE:NAME="base",VALUE="https://withheld.example"\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=500000\n{$base}/variant.m3u8');
await assert.rejects(hlsContext.hlsResources(variableMaster), /withheld.example.*子清单/);
assert.ok(!manifestRequests.includes('https://withheld.example/variant.m3u8'));

const longPlaylist = `${hlsOrigin}/long.m3u8`;
const longSegment = index => `segment-${index}.ts?token=exact&part=${index}`;
const longPlaylistBody = count => '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-KEY:METHOD=AES-128,URI="enc.key"\n' +
  Array.from({ length: count }, (_, index) => `#EXTINF:2,\n${longSegment(index === 1 ? 0 : index)}\n`).join('') + '#EXT-X-ENDLIST\n';
playlists.set(longPlaylist, longPlaylistBody(651));
const longResources = await hlsContext.hlsResources(longPlaylist);
assert.equal(longResources.media.size, 651);
assert.ok(longResources.media.has(`${hlsOrigin}/${longSegment(650)}`));
assert.deepEqual([...longResources.keys], [`${hlsOrigin}/enc.key`]);
installedMediaRules = Array.from({ length: 4350 }, () => ({ condition: {} }));
const packed = await hlsContext.makeHlsMediaRules(1, new URL(domain), longResources.media);
assert.ok(packed.length < 650);
const matchesPacked = (rules, url) => rules.some(({ condition }) => condition.regexFilter ?
  new RegExp(condition.regexFilter).test(url) : condition.urlFilter === '|' + url + '|');
for (const url of longResources.media) assert.ok(matchesPacked(packed, url));
for (const url of [hlsOrigin + '/enc.key', hlsOrigin + '/' + longSegment(1), hlsOrigin + '/' + longSegment(651),
  hlsOrigin + '/' + longSegment(650) + '#t=1', hlsOrigin + '/' + longSegment(650).replace('exact', 'Exact')]) {
  assert.equal(matchesPacked(packed, url), false);
}
const regexSupport = dnr.isRegexSupported;
dnr.isRegexSupported = async () => ({ isSupported: false });
await assert.rejects(hlsContext.makeHlsMediaRules(1, new URL(domain), longResources.media), /需要 651 条.*仅剩 650 条/);
dnr.isRegexSupported = regexSupport;
installedMediaRules.pop();
const withKeySlot = await hlsContext.makeHlsMediaRules(1, new URL(domain), longResources.media, { pendingKeys: longResources.keys });
assert.ok(withKeySlot.length < longResources.media.size);
const longRules = await hlsContext.makeHlsMediaRules(1, new URL(domain), longResources.media);
assert.equal(longRules.length, 651);
assert.equal(longRules.at(-1).condition.urlFilter, `|${hlsOrigin}/${longSegment(650)}|`);
installedMediaRules = Array.from({ length: 1000 }, () => ({ condition: { regexFilter: '^unused$' } }));
await assert.rejects(hlsContext.makeHlsMediaRules(1, new URL(domain), new Set([literalOperator])), /需要 1 条正则规则.*仅剩 0 条/);
playlists.set(longPlaylist, longPlaylistBody(4999));
assert.equal((await hlsContext.hlsResources(longPlaylist)).media.size, 4999);
playlists.set(longPlaylist, longPlaylistBody(5000));
installedMediaRules = [{ condition: {} }];
const huge = await hlsContext.hlsResources(longPlaylist);
const bigRules = await hlsContext.makeHlsMediaRules(1, new URL(domain), huge.media);
assert.ok(bigRules.length < 1000);
assert.ok(matchesPacked(bigRules, hlsOrigin + '/' + longSegment(4999)));
const specialUrls = new Set(['a', 'b', 'c'].map(id => hlsOrigin + '/part?sig=*+.' + id + '|(foo)#id'));
installedMediaRules = Array.from({ length: 4999 }, () => ({ condition: {} }));
const specialRules = await hlsContext.makeHlsMediaRules(1, new URL(domain), specialUrls);
assert.equal(specialRules.length, 1);
for (const url of specialUrls) {
  assert.ok(matchesPacked(specialRules, url));
  assert.ok(!matchesPacked(specialRules, url.replace('*', 'x')));
  assert.ok(!matchesPacked(specialRules, url.slice(0, -1)));
}
playlists.set(longPlaylist, '#EXTM3U\n' + Array.from({ length: 20000 }, (_, i) => '#EXTINF:1,\n' + i + '\n').join('') + '#EXT-X-ENDLIST');
await assert.rejects(hlsContext.hlsResources(longPlaylist), /超过 20000/);
const popupScript = await extensionFile('popup.js');
const markup = await extensionFile('popup.html');
assert.match(markup, /<input id="auto-enhance"[^>]* type="checkbox" role="switch"[^>]* disabled>/);
assert.doesNotMatch(markup, /gpu-boost/);
for (const locale of ['zh-CN', 'en-US']) {
  let page = {};
  let nativeStatus = { state: 'idle' };
  let rejectFollow = false;
  let poll;
  const backend = worker(false, [], { document: playingVideo }, [], packet => {
    if (packet.action === 'stop') nativeStatus = { state: 'idle' };
    return nativeStatus;
  });
  const messages = [];
  const permissionRequests = [];
  let allowHls = false;
  const controls = new Map();
  const document = {
    documentElement: {},
    querySelectorAll: () => [...markup.matchAll(/data-i18n="(\w+)"/g)].map(([, i18n]) => ({ dataset: { i18n } })),
    querySelector(selector) {
      if (!controls.has(selector)) controls.set(selector, {
        dataset: {},
        querySelectorAll: () => [], addEventListener(name, listener) { this[name] = listener; },
      });
      return controls.get(selector);
    },
  };
  const chrome = {
    tabs: { query: async () => [tab] },
    permissions: { request: async value => { permissionRequests.push(value); return allowHls; } },
    runtime: { onMessage: event(), sendMessage: async message => {
      messages.push(message);
      if (message.type === 'inspect') return page;
      if (message.type === 'patch-cors') return {};
      if (rejectFollow && message.type === 'follow') return { error: 'Failed to save automatic enhancement' };
      return backend.send(message.type)(message);
    } },
  };
  vm.runInContext(popupScript, extensionContext({ chrome, document, URL, crypto, setInterval: callback => { poll = callback; } }, locale));
  await new Promise(setImmediate);
  const autoEnhance = controls.get('#auto-enhance');
  const playbackAction = controls.get('#playback-action');
  const siteSettings = controls.get('#loopback-settings');
  const status = controls.get('#status');
  assert.equal(autoEnhance.checked, false);
  assert.equal(playbackAction.hidden, true);
  rejectFollow = true;
  autoEnhance.checked = true;
  await autoEnhance.change();
  assert.equal(autoEnhance.checked, false);
  assert.equal(status.textContent, 'Failed to save automatic enhancement');
  rejectFollow = false;
  autoEnhance.checked = true;
  await autoEnhance.change();
  assert.equal(state.enabled, true);
  assert.equal(autoEnhance.checked, true);
  assert.equal(messages.findLast(message => message.type === 'follow').requestLoopback, undefined);
  assert.equal(permissionRequests.length, 0);
  assert.equal(playbackAction.hidden, true);

  page = { documentId: 'document', canStart: true };
  await poll();
  assert.equal(playbackAction.hidden, true);
  page.loopback = { state: 'prompt', settingsSite: domain, status: 'Waiting for local connection' };
  await poll();
  assert.equal(playbackAction.hidden, false);
  assert.equal(playbackAction.dataset.action, 'loopback');
  assert.equal(status.textContent, page.loopback.status);
  await playbackAction.click();
  assert.equal(messages.findLast(message => message.type === 'follow').requestLoopback, true);
  assert.equal(permissionRequests.length, 0);
  page.loopback.state = 'denied';
  await poll();
  assert.equal(playbackAction.hidden, true);
  assert.equal(siteSettings.hidden, false);
  page = { documentId: 'document', startFailed: true };
  await poll();
  assert.equal(playbackAction.dataset.action, 'retry');
  page = { embeddedSite: embeddedPermission };
  await poll();
  assert.equal(playbackAction.dataset.action, 'embedded');
  await playbackAction.click();
  assert.equal(permissionRequests.at(-1).origins.includes(embeddedPermission), true);
  assert.equal(autoEnhance.checked, true);
  assert.equal(status.dataset.error, 'true');

  page = { ...recovery, origin: domain, documentId: 'document', mediaPatchSite: hlsOrigin + '/*', status: recovery.reason };
  await poll();
  assert.equal(playbackAction.dataset.action, 'recover');
  await playbackAction.click();
  assert.deepEqual([...permissionRequests.at(-1).origins], [domain + '/*', hlsOrigin + '/*']);
  assert.equal(messages.some(message => message.type === 'patch-cors'), false);
  assert.match(status.textContent, /未重载|not reloaded/);
  allowHls = true;
  await playbackAction.click();
  assert.equal(messages.findLast(message => message.type === 'patch-cors').video, recovery.patchVideo);

  for (const [kind, site, description] of [
    ['playlist', childSite, /子清单|child playlist/],
    ['segment', childSite, /分片|media segments/],
    ['key', keySite, /密钥服务器|key request/],
    ['credentialedRedirect', childSite, /登录凭据|login credentials/],
  ]) {
    page = { origin: domain, documentId: 'document', corsFailed: true, mediaPatchSite: hlsOrigin + '/*',
      patchVideo: 'current-video', hlsPermission: { kind, site } };
    allowHls = false;
    const before = messages.filter(message => message.type === 'patch-cors').length;
    await poll();
    assert.equal(playbackAction.dataset.action, 'hls');
    await playbackAction.click();
    assert.deepEqual([...permissionRequests.at(-1).origins], [site]);
    assert.equal(messages.filter(message => message.type === 'patch-cors').length, before);
    assert.match(status.textContent, /未授权|denied/);
    allowHls = true;
    await playbackAction.click();
    assert.ok(status.textContent.includes(new URL(site).hostname));
    assert.match(status.textContent, description);
    const retry = messages.findLast(message => message.type === 'patch-cors');
    assert.equal(retry.video, 'current-video');
    assert.equal(retry.documentId, 'document');
    assert.equal(retry.hlsSite, site);
    assert.equal(retry.mediaSite, hlsOrigin + '/*');
  }

  page = { documentId: 'document', canStart: true };
  nativeStatus = { state: 'running', sessionId: 'other', owner: '2:other' };
  await poll();
  assert.equal(playbackAction.dataset.action, 'switch');
  page = { documentId: 'document', canStop: true };
  nativeStatus = { state: 'running', sessionId: 'current', owner: `${tab.id}:document` };
  await poll();
  assert.equal(playbackAction.hidden, true);
  autoEnhance.checked = false;
  await autoEnhance.change();
  assert.equal(state.enabled, false);
  assert.equal(autoEnhance.checked, false);
  assert.equal(backend.messages.some(message => message.type === 'webvfg-frame-stop'), true);
  assert.equal(backend.nativeActions.includes('stop'), true);
}
const withoutTab = worker(false);
const savedOrigins = [...state.enabledOrigins];
await withoutTab.send('follow')({ tabId: undefined });
assert.equal(state.enabled, true);
assert.deepEqual(state.enabledOrigins, savedOrigins);
assert.equal(withoutTab.inspections, 0);
await withoutTab.send('stop')();
console.log('MVP source limits, popup controls, preference persistence, readable video selection and HLS CORS recovery passed.');
