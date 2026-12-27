import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { extensionContext } from './extension-i18n-fixture.mjs';

export const script = await readFile(new URL('../chrome-extension/frame-player.js', import.meta.url), 'utf8');
export const flush = () => new Promise(setImmediate);
export const direct = { port: 14200, ticket: 'direct-ticket', outputPort: 14201, outputTicket: 'output-ticket' };
export const connection = { sessionId: 'session', direct, limits: { longSide: 1920, shortSide: 1080, frameRate: 60 } };

export function fixture(permission = 'granted', { width = 4, height = 4, fps = 60, secure = true, policyAllowed = true,
  locale, slowMse = false, frame = {}, player = script, onWrap, timePack, PerformanceObserver, track, presentWrites = false,
  wallClock = Date } = {}) {
  const sockets = [], requests = [], copies = [], copyTargets = [], copyOptions = [], copyFormats = [], notifications = [];
  let messageHandler;
  let openFrames = 0, clonedFrames = 0;
  const autoTrack = track === undefined;
  const timestamps = new Map();
  let ordinal = 0;
  track ??= { async write(frame) {
    if (presentWrites) present(outputVideo, { mediaTime: frame.timestamp / 1e6, presentedFrames: ++ordinal,
      expectedDisplayTime: now, processingDuration: 0 });
  } };
  // Uplink and statistics fixtures finish output immediately. Scheduling tests supply a manual track.
  if (autoTrack) player = player.replace('sent.set(ts, entry);', 'recordWrite(entry.tick, ts); sent.set(ts, entry);');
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
    async play() {}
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
    receive(data) { return this.onmessage?.({ data: data instanceof ArrayBuffer ? data : JSON.stringify(data) }); }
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
  function present(element, metadata, callbackTime = now) {
    const callbacks = [...element.callbacks];
    element.callbacks.clear();
    for (const callback of callbacks) callback(callbackTime, metadata);
  }
  const window = new EventTarget();
  const context = {
    recordWrite: (tick, ts) => timestamps.set(tick, ts),
    timePack, PerformanceObserver, ArrayBuffer, AbortController, AbortSignal, atob, document, WebSocket: Socket, window,
    isSecureContext: secure, Date: wallClock,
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
    OffscreenCanvas: class {
      constructor(width, height) { Object.assign(this, { width, height }); }
      getContext() { return { drawImage() {} }; }
    },
    VideoFrame: class {
      format = 'NV12';
      colorSpace = { transfer: 'bt709', primaries: 'bt709', matrix: 'bt709', fullRange: false };
      constructor(element, options) {
        if (element instanceof context.VideoFrame) assert.ok(!element.closed, 'Using a closed frame');
        if (element instanceof Video && (legacy || !options)) onWrap?.();
        this.timestamp = options?.timestamp ?? element.timestamp;
        this.displayWidth = options?.displayWidth ?? element.displayWidth ?? element.videoWidth ?? element.width;
        this.displayHeight = options?.displayHeight ?? element.displayHeight ?? element.videoHeight ?? element.height;
        this.visibleRect = options?.visibleRect ?? element.visibleRect ?? { x: 0, y: 0, width: this.displayWidth,
          height: this.displayHeight, ...(element instanceof Video && frame.crop) };
        this.format = element instanceof context.OffscreenCanvas ? 'RGBA' : element.format ?? frame.format ?? this.format;
        this.rotation = frame.rotation;
        this.flip = frame.flip;
        Object.assign(this.colorSpace, frame.color);
        openFrames++;
      }
      copyTo(destination, options) {
        copyFormats.push(this.format);
        copyOptions.push(options);
        copyTargets.push(destination);
        return new Promise((resolve, reject) => copies.push(error => error ? reject(error) : resolve()));
      }
      clone() { clonedFrames++; return new this.constructor(this); }
      close() {
        assert.ok(!this.closed, 'Frame closed twice');
        this.closed = true;
        openFrames--;
      }
    },
    location: { hostname: 'video.example' }, performance: { timeOrigin: 1000, now: () => now },
    navigator: { permissions: { query: async ({ name }) => {
      assert.equal(name, 'loopback-network');
      if (permission === 'unavailable') throw new TypeError('Unsupported permission');
      return Object.assign(new EventTarget(), { state: await permission });
    } } },
    setTimeout(callback, delay) {
      if (autoTrack && callback.name === 'pump') {
        const id = ++nextTimer;
        timers.set(id, { callback, delay });
        queueMicrotask(() => {
          if (!timers.delete(id)) return;
          const previous = now;
          now += delay;
          try { callback(); } finally { now = previous; }
        });
        return id;
      }
      timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); }, requestAnimationFrame(callback) { animation = callback; return 1; },
    cancelAnimationFrame() { animation = undefined; },
    chrome: { storage: { onChanged: { addListener() {} } }, runtime: { onMessage: { addListener(handler) { messageHandler = handler; } },
      async sendMessage(message) { notifications.push(message.type); } } },
  };
  if (track) Object.assign(context, {
    VideoDecoder: class {
      static async isConfigSupported(config) {
        return track.isConfigSupported ? track.isConfigSupported(config) : { supported: true };
      }
      constructor(callbacks) { Object.assign(this, callbacks); track.decoder = this; }
      configure(config) { this.config = config; }
      decode(chunk) { this.chunk = chunk; if (autoTrack) this.complete(); }
      complete() { this.output(new context.VideoFrame(video, this.chunk)); }
      close() { this.state = 'closed'; }
    },
    EncodedVideoChunk: track.chunkType ?? class { constructor(data) { Object.assign(this, data); } },
    MediaStreamTrackGenerator: class {
      constructor() { track.generator = this; }
      writable = { getWriter: () => ({ write: track.write, async abort() {} }) };
      stop() { track.stopped = true; }
    },
    MediaStream: class {}
  });
  const legacy = player.includes('function mseOutput(') ? ', hevcSyncSamples, mseOutput' : '';
  // Retired labels are needed only when replaying an old player.
  if (legacy) player = player.replaceAll("'statsAppended'", "'statsTrackWritten'")
    .replaceAll("'statsAppend'", "'statsTrackWrite'").replaceAll("'statsAfterAppend'", "'statsAfterWrite'")
    .replaceAll("'statsMseWaits'", "'statsTrackMisses'").replaceAll("'statsMseLead'", "'statsTrackTarget'");
  vm.runInContext(player.replace('  chrome.runtime.onMessage.addListener',
    '  globalThis.pipeline = { framePairing, frameStream, loopbackState, requestLoopback, verifyLoopback, sourceCadence, start' + legacy + ' };\n  chrome.runtime.onMessage.addListener'), extensionContext(context, locale));
  return { ...context.pipeline, sockets, requests, copies, copyTargets, video, addVideo, document, window,
    notifications,
    message(message) { return new Promise(resolve => messageHandler(message, {}, resolve)); },
    copyOptions, copyFormats, get openFrames() { return openFrames; },
    get clonedFrames() { return clonedFrames; },
    get panel() { return panel; },
    get outputVideo() { return outputVideo; },
    get sourceBuffer() { return sourceBuffer; },
    render(at = now) { now = at; animation?.(now); },
    presentOutput(tick, at, presentedFrames) {
      now = at;
      present(outputVideo, { mediaTime: timestamps.has(tick) ? timestamps.get(tick) / 1e6 : tick / 90000, presentedFrames, expectedDisplayTime: now, processingDuration: 0 });
    },
    report() {
      outputVideo.dispatchEvent(new Event('webvfg-measure'));
      return JSON.parse(outputVideo.dataset.report);
    },
    advance: ms => { now += ms; },
    timeout() {
      const [id, { callback }] = [...timers].sort(([, a], [, b]) => a.delay - b.delay)[0];
      timers.delete(id);
      callback();
    },
    frame(index, element = video, at = index * 1000 / fps, presentedFrames = index + 1, delay = 0) {
      now = at + delay;
      element.timestamp = Math.round(index * 1e6 / fps);
      present(element, { mediaTime: index / fps, presentedFrames, presentationTime: at }, at);
    },
  };
}

export function startPage(page, limits = connection.limits, statsMode) {
  page.sourceCadence(page.video);
  for (let index = 0; index < 10; index++) page.frame(index);
  const session = page.start(page.video, { ...connection, limits, statsMode });
  return { session, connected: session.connect() };
}
