import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const extensionFile = name => readFile(new URL('../chrome-extension/' + name, import.meta.url), 'utf8');
const event = () => ({ addListener() {} });
const domain = 'https://video.example';

const frameScript = await extensionFile('frame-player.js');
const defaultLimits = { longSide: 2560, shortSide: 1440, frameRate: 45 };
function videoPage(width, height, takingFramesFails = false, cors) {
  let onMessage;
  const videos = [];
  const document = { querySelectorAll: () => videos };
  const window = { innerWidth: 1920, innerHeight: 1080 };
  document.defaultView = window;
  class Video {
    constructor(width, height, takingFramesFails) {
      this.videoWidth = width;
      this.videoHeight = height;
      this.takingFramesFails = takingFramesFails;
    }
    ownerDocument = document;
    readyState = 2;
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
      if (video.takingFramesFails) throw new DOMException('The frame is not origin-clean.', 'SecurityError');
    }
    colorSpace = { transfer: 'bt709' };
    close() {}
  }
  const video = new Video(width, height, takingFramesFails);
  videos.push(video);
  vm.runInNewContext(frameScript, { chrome: { runtime: { onMessage: { addListener: listener => { onMessage = listener; } } } },
    location: { origin: domain }, document, window, VideoFrame, HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    HTMLVideoElement: Video, webVfgMediaCors: cors });
  return {
    addVideo(width, height) { videos.push(new Video(width, height, false)); },
    inspect(limits = defaultLimits) {
      return new Promise(resolve => onMessage({ type: 'webvfg-frame-inspect', playingOnly: true, limits }, {}, resolve));
    },
    frames(fps, count = 10, stride = 1, precision = 3) {
      for (let i = 0; i < count; i++) {
        for (const video of videos) video.onFrame?.(0,
          { mediaTime: Number((i * stride / fps).toFixed(precision)), presentedFrames: 1 + i * stride });
      }
    },
    seek() { video.events.get('seeking')(); },
    resize(width, height) {
      video.videoWidth = width;
      video.videoHeight = height;
      video.events.get('resize')();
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

const corsContext = vm.createContext({
  location: { origin: domain }, URL, document: { querySelectorAll: () => [] },
  MutationObserver: class { observe() {} },
  chrome: { storage: { onChanged: event(), local: { get: async () => ({}) } } },
});
vm.runInContext(await extensionFile('media-cors.js'), corsContext);
const cors = corsContext.webVfgMediaCors;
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
assert.match(cors.inspect(media('blob:https://video.example/stream', 'blob:https://video.example/stream')).reason, /未找到/);

const workerScript = await extensionFile('worker.js');
const state = {};
const tab = { id: 1, url: domain + '/watch' };
const popup = 'chrome-extension://example/popup.html';
function worker(allowed, embeddedFrames = [], inspectedVideos = {}, visibleEmbeds = [], nativeStatus = { state: 'idle' }) {
  let onMessage, onNativeMessage, inspections = 0;
  const messages = [], nativeActions = [];
  const chrome = {
    runtime: {
      getURL: file => 'chrome-extension://example/' + file,
      connectNative: () => ({
        onMessage: { addListener: listener => { onNativeMessage = listener; } },
        onDisconnect: event(),
        postMessage: packet => {
          nativeActions.push(packet.action);
          queueMicrotask(() => onNativeMessage({ requestId: packet.requestId, ...nativeStatus }));
        },
      }),
      onStartup: event(), onInstalled: event(), onConnect: event(),
      onMessage: { addListener: listener => { onMessage = listener; } },
    },
    storage: { local: { get: async defaults => structuredClone({ ...defaults, ...state }),
      set: async changes => Object.assign(state, structuredClone(changes)) } },
    tabs: { get: async () => tab, query: async () => [tab], onRemoved: event(), onActivated: event(), onUpdated: event(),
      sendMessage: async (_tabId, message, { documentId }) => {
        messages.push(structuredClone(message));
        if (message.type === 'webvfg-frame-embeds') return visibleEmbeds;
        return inspectedVideos[documentId];
      } },
    windows: { onFocusChanged: event() },
    webNavigation: { getAllFrames: async () => [{ frameId: 0, documentId: 'document', url: tab.url }, ...embeddedFrames] },
    scripting: { executeScript: async () => { inspections++; return [{}]; },
      getRegisteredContentScripts: async () => [], registerContentScripts: async () => {} },
    permissions: { contains: async ({ origins }) => origins.every(origin => allowed === true || allowed?.has?.(origin)),
      onAdded: event(), onRemoved: event() },
  };
  vm.runInNewContext(workerScript, { chrome, URL, clearTimeout() {}, setTimeout() {} });
  return {
    messages,
    nativeActions,
    get inspections() { return inspections; },
    send: type => data => new Promise((resolve, reject) => onMessage({ type, tabId: tab.id, ...data }, { url: popup },
      result => result.error ? reject(Error(result.error)) : resolve(result))),
  };
}

const initial = worker(false);
assert.equal((await initial.send('preferences')()).enabled, false);
assert.deepEqual(structuredClone((await initial.send('preferences')()).sourceLimits), { resolution: 1440, frameRate: 45 });
await initial.send('source-limits')({ resolution: 2160 });
await initial.send('source-limits')({ frameRate: 60 });
await assert.rejects(initial.send('source-limits')({ frameRate: 50 }), /有效的开启阈值/);
assert.deepEqual(state.sourceLimits, { resolution: 2160, frameRate: 60 });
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
assert.deepEqual(authorizedRestart.messages[0].limits, { longSide: 3840, shortSide: 2160, frameRate: 60 });
assert.equal((await authorizedRestart.send('preferences')()).showStats, true);
await authorizedRestart.send('stop')();
const disabledRestart = worker(true);
await new Promise(setImmediate);
assert.equal((await disabledRestart.send('preferences')()).enabled, false);
assert.equal(disabledRestart.inspections, 0);
assert.equal(state.showStats, true);

const running = worker(true, [], {}, [], { state: 'running', owner: '1:document' });
await running.send('status')();
await running.send('source-limits')({ resolution: 720, frameRate: 24 });
assert.deepEqual(running.messages, [{ type: 'webvfg-frame-limits', limits: { longSide: 1280, shortSide: 720, frameRate: 24 } }]);

const embeddedOrigin = 'https://embed.example';
const embeddedPermission = embeddedOrigin + '/*';
const embeddedFrames = [
  { frameId: 1, parentFrameId: 0, documentId: 'embedded', url: embeddedOrigin + '/player' },
  { frameId: 2, parentFrameId: 0, documentId: 'small', url: 'https://small.example/ad' },
  { frameId: 3, parentFrameId: 0, documentId: 'hidden', url: 'https://hidden.example/ad' },
];
const inspectedVideos = {
  document: blocked,
  embedded: { canStart: true, canStop: false, score: 1, origin: embeddedOrigin },
};
const hints = [{ origin: embeddedOrigin, score: 300000 }, { origin: 'https://small.example', score: 35000 }];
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

const corsWorker = worker(true, [], { document: needsCors });
await corsWorker.send('follow')();
assert.deepEqual(corsWorker.messages.map(message => message.type), ['webvfg-frame-inspect', 'webvfg-frame-cors']);
assert.deepEqual(corsWorker.messages[1].limits, corsWorker.messages[0].limits);
assert.deepEqual(corsWorker.nativeActions, ['status']);
console.log('MVP source limits, Chrome preference persistence, and readable video selection passed.');
