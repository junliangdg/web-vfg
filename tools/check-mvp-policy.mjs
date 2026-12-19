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
      if (video.takingFramesFails) throw new DOMException('The frame is not origin-clean.', 'SecurityError');
    }
    colorSpace = { transfer: 'bt709' };
    close() {}
  }
  const video = new Video(width, height, takingFramesFails);
  videos.push(video);
  vm.runInContext(frameScript, extensionContext({ chrome: { runtime: { onMessage: { addListener: listener => { onMessage = listener; } },
    sendMessage: async message => { notifications.push(structuredClone(message)); } } },
    location: { origin: domain }, document, window, VideoFrame, HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    HTMLVideoElement: Video, webVfgMediaCors: cors }, locale));
  return {
    addVideo(width, height) { videos.push(new Video(width, height, false)); },
    notifications,
    inspect(limits = defaultLimits, watchCadence = false) {
      return new Promise(resolve => onMessage({ type: 'webvfg-frame-inspect', playingOnly: true, limits, watchCadence }, {}, resolve));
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

const corsContext = extensionContext({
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
assert.match(cors.inspect(media('blob:https://video.example/stream', 'blob:https://video.example/stream')).reason, /无法用原地址重载/);
assert.match(cors.inspect({ ...media(firstMedia, firstMedia), crossOrigin: 'use-credentials' }).reason, /播放器已设置 CORS/);

const workerScript = await extensionFile('worker.js');
const state = {};
const tab = { id: 1, url: domain + '/watch', active: true };
const popup = 'chrome-extension://example/popup.html';
const probeHost = { state: 'idle', port: 14200, permissionProbe: true, ticket: 'permission-ticket', proof: 'permission-proof' };
function worker(allowed, embeddedFrames = [], inspectedVideos = {}, visibleEmbeds = [], nativeStatus = { state: 'idle' },
  loopback = 'granted', probe = async () => 'failed', browserError, locale) {
  let onMessage, onNativeMessage, onSocketError, inspections = 0, wake;
  const frames = [{ frameId: 0, documentId: 'document', url: tab.url }, ...embeddedFrames];
  const messages = [], nativeActions = [], broadcasts = [];
  const chrome = {
    runtime: {
      getURL: file => 'chrome-extension://example/' + file,
      connectNative: () => ({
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
    declarativeNetRequest: { getSessionRules: async () => [] },
    webRequest: { onBeforeRedirect: event(), onHeadersReceived: event(), onResponseStarted: event(), onErrorOccurred: { addListener: (listener, filter) => {
      if (filter.types.includes('websocket')) onSocketError = listener;
    } } },
    scripting: { executeScript: async () => { inspections++; return [{}]; },
      getRegisteredContentScripts: async () => [], registerContentScripts: async () => {} },
    permissions: { contains: async ({ origins }) => origins.every(origin => allowed === true || allowed?.has?.(origin)),
      onAdded: event(), onRemoved: event() },
  };
  vm.runInContext(workerScript, extensionContext({ chrome, URL, performance, clearTimeout() {}, setTimeout() {} }, locale));
  return {
    messages,
    nativeActions,
    broadcasts,
    frames,
    async sourceMessage(type, sender = { tab, documentId: 'document', documentLifecycle: 'active' }) {
      onMessage({ type }, sender, () => {});
      await new Promise(setImmediate);
    },
    async detectAgain() { wake(); await new Promise(setImmediate); },
    get inspections() { return inspections; },
    send: type => data => new Promise((resolve, reject) => onMessage({ type, tabId: tab.id, ...data }, { url: popup },
      result => result.error ? reject(Error(result.error)) : resolve(result))),
  };
}

const initial = worker(false);
assert.equal((await initial.send('preferences')()).gpuBoost, false);
await assert.rejects(initial.send('gpu-boost')({ gpuBoost: 'true' }));
assert.equal((await initial.send('gpu-boost')({ gpuBoost: true })).gpuBoost, true);
assert.equal((await worker(false).send('preferences')()).gpuBoost, true);
assert.deepEqual(initial.nativeActions, []);
await initial.send('gpu-boost')({ gpuBoost: false });
assert.equal(state.gpuBoost, false);
state.gpuBoost = 'true';
assert.equal((await worker(false).send('preferences')()).gpuBoost, false);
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
const boostCommands = [];
const boostWorker = worker(true, [], { document: playingVideo }, [], packet => {
  boostCommands.push(structuredClone(packet));
  return packet.action === 'start' ? { sessionId: 'video', directTicket: 'up', outputTicket: 'down' } : { state: 'idle' };
});
await boostWorker.send('gpu-boost')({ gpuBoost: true });
await boostWorker.send('follow')();
assert.equal(boostCommands.find(command => command.action === 'start').gpuBoost, true);
await boostWorker.send('stop')();
const updates = [];
const liveBoost = worker(true, [], {}, [], packet => {
  if (packet.action === 'gpu-boost') updates.push([packet.sessionId, packet.gpuBoost]);
  return { state: 'running', sessionId: 'active', owner: '1:document' };
});
assert.equal((await liveBoost.send('status')()).gpuBoost, true);
await liveBoost.send('gpu-boost')({ gpuBoost: false });
assert.deepEqual(updates, [['active', false]]);
assert.equal((await liveBoost.send('status')()).gpuBoost, false);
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

const running = worker(true, [], {}, [], { state: 'running', owner: '1:document' });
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
assert.deepEqual(corsWorker.nativeActions, ['status']);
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
    const page = worker(true, [], {}, [], { errorCode, error: hostDiagnostic }, 'granted', undefined, undefined, locale);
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
const hlsContext = extensionContext({
  URL, AbortSignal, TextDecoder,
  chrome: {
    runtime: { getURL: name => name, onMessage: event(), onStartup: event(), onInstalled: event() },
    storage: { local: { get: async defaults => defaults } },
    declarativeNetRequest: { MAX_NUMBER_OF_SESSION_RULES: 5000, MAX_NUMBER_OF_REGEX_RULES: 1000,
      getSessionRules: async () => installedMediaRules, isRegexSupported: async () => ({ isSupported: true }) },
    webRequest: { onBeforeRedirect: event(), onHeadersReceived: event(), onResponseStarted: event(), onErrorOccurred: event() },
    tabs: { onRemoved: event(), onActivated: event(), onUpdated: event() },
    windows: { onFocusChanged: event() }, webNavigation: { onCommitted: event() },
    permissions: { onAdded: event(), onRemoved: event() },
  },
  fetch: async (url, options) => {
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Range, 'bytes=0-');
    manifestRequests.push(url);
    assert.ok(playlists.has(url));
    return playlistResponses.get(url) ?? new Response(playlists.get(url));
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
await assert.rejects(hlsContext.hlsResources(masterPlaylist, async () => ({ status: 403 })), /页面重试后仍返回 HTTP 403/);
await assert.rejects(hlsContext.hlsResources(masterPlaylist, async () => ({ failure: 'network' })), /播放器页面也无法读取/);
playlistResponses.delete(masterPlaylist);
playlistResponses.set(variantPlaylist, Response.redirect(`${hlsOrigin}/other`, 302));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /HLS 子清单请求发生重定向/);
playlistResponses.set(variantPlaylist, new Response('<html>', { headers: { 'Content-Type': 'text/html' } }));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /HLS 子清单返回 HTML/);
playlistResponses.set(variantPlaylist, new Response(videoPlaylistBody, { status: 206, headers: { 'Content-Range': 'bytes 0-7/100' } }));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /HLS 子清单仅返回了部分内容/);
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
const keyRule = structuredClone(await hlsContext.makeMediaRule(1, new URL(domain), sameCdnKey, true));
assert.equal(keyRule.condition.urlFilter, `|${sameCdnKey}|`);
assert.deepEqual(keyRule.condition.tabIds, [1]);
assert.deepEqual(keyRule.condition.resourceTypes, ['media']);
assert.deepEqual(keyRule.action.responseHeaders, [{ header: 'access-control-allow-origin', operation: 'set', value: domain }]);
assert.deepEqual(keyRule.condition.responseHeaders, [{ header: 'content-length', values: ['16'] }]);
assert.deepEqual(keyRule.condition.excludedResponseHeaders, [
  { header: 'access-control-allow-origin' }, { header: 'access-control-allow-credentials' }, { header: 'location' },
  { header: 'content-type', excludedValues: ['application/octet-stream', 'application/octet-stream;*'] },
]);
playlists.set(variantPlaylist, aesPlaylistBody.replace(keyUrl, 'one.m4s?token=1'));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /媒体与密钥声明使用了同一个地址/);
playlists.set(variantPlaylist, aesPlaylistBody.replace('AES-128', 'SAMPLE-AES'));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /不支持的加密方式/);
playlists.set(variantPlaylist, videoPlaylistBody.replace('one.m4s', 'https://another.example/one.m4s'));
await assert.rejects(hlsContext.hlsResources(masterPlaylist), /来自另一个来源/);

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
await assert.rejects(hlsContext.makeHlsMediaRules(1, new URL(domain), longResources.media), /需要 651 条.*仅剩 650 条/);
installedMediaRules.pop();
const longRules = await hlsContext.makeHlsMediaRules(1, new URL(domain), longResources.media);
assert.equal(longRules.length, 651);
assert.equal(longRules.at(-1).condition.urlFilter, `|${hlsOrigin}/${longSegment(650)}|`);
installedMediaRules = Array.from({ length: 1000 }, () => ({ condition: { regexFilter: '^unused$' } }));
await assert.rejects(hlsContext.makeHlsMediaRules(1, new URL(domain), new Set([literalOperator])), /需要 1 条正则规则.*仅剩 0 条/);
playlists.set(longPlaylist, longPlaylistBody(4999));
assert.equal((await hlsContext.hlsResources(longPlaylist)).media.size, 4999);
playlists.set(longPlaylist, longPlaylistBody(5000));
await assert.rejects(hlsContext.hlsResources(longPlaylist), /超过 Chrome 会话的 4999 条附加规则上限/);
const popupScript = await extensionFile('popup.js');
const markup = await extensionFile('popup.html');
for (const name of ['auto-enhance', 'gpu-boost']) {
  assert.match(markup, new RegExp(`<input id="${name}"[^>]* type="checkbox" role="switch"[^>]* disabled>`));
}
for (const locale of ['zh-CN', 'en-US']) {
  let page = {};
  let nativeStatus = { state: 'idle' };
  let rejectFollow = false;
  let poll;
  const backend = worker(false, [], {}, [], packet => {
    if (packet.action === 'stop') nativeStatus = { state: 'idle' };
    return nativeStatus;
  });
  const messages = [];
  const permissionRequests = [];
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
    permissions: { request: async value => { permissionRequests.push(value); return false; } },
    runtime: { onMessage: event(), sendMessage: async message => {
      messages.push(message);
      if (message.type === 'inspect') return page;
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

  const checkbox = controls.get('#gpu-boost');
  assert.equal(checkbox.disabled, false);
  assert.equal(checkbox.checked, false);
  for (const checked of [true, false]) {
    checkbox.checked = checked;
    await checkbox.change();
    assert.equal(state.gpuBoost, checked);
    assert.equal(checkbox.checked, checked);
  }
}
const withoutTab = worker(false);
const savedOrigins = [...state.enabledOrigins];
await withoutTab.send('follow')({ tabId: undefined });
assert.equal(state.enabled, true);
assert.deepEqual(state.enabledOrigins, savedOrigins);
assert.equal(withoutTab.inspections, 0);
await withoutTab.send('stop')();
console.log('MVP source limits, popup enhancement controls, GPU Boost live updates, Chrome preference persistence, and readable video selection passed.');
