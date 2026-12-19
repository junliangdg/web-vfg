import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { extensionContext } from './extension-i18n-fixture.mjs';

export const script = await readFile(new URL('../chrome-extension/frame-player.js', import.meta.url), 'utf8');
export const flush = () => new Promise(setImmediate);
export const direct = { port: 14200, ticket: 'direct-ticket', outputPort: 14201, outputTicket: 'output-ticket' };
export const connection = { sessionId: 'session', direct, limits: { longSide: 1920, shortSide: 1080, frameRate: 60 } };

export function fixture(permission = 'granted', { width = 4, height = 4, fps = 60, secure = true, policyAllowed = true,
  locale, slowMse = false, frame = {}, player = script, onWrap, timePack, PerformanceObserver } = {}) {
  const sockets = [], requests = [], copies = [], copyTargets = [], copyOptions = [];
  let openFrames = 0;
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
  function present(element, metadata, callbackTime = now) {
    const callbacks = [...element.callbacks];
    element.callbacks.clear();
    for (const callback of callbacks) callback(callbackTime, metadata);
  }
  const window = new EventTarget();
  const context = {
    timePack, PerformanceObserver, ArrayBuffer, AbortController, AbortSignal, atob, document, WebSocket: Socket, window, isSecureContext: secure,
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
        onWrap?.();
        this.visibleRect = { x: 0, y: 0, width: element.videoWidth, height: element.videoHeight, ...frame.crop };
        this.format = frame.format ?? this.format;
        Object.assign(this.colorSpace, frame.color);
        openFrames++;
      }
      copyTo(destination, options) {
        copyOptions.push(options);
        copyTargets.push(destination);
        return new Promise((resolve, reject) => copies.push(error => error ? reject(error) : resolve()));
      }
      close() { openFrames--; }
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
  vm.runInContext(player.replace('  chrome.runtime.onMessage.addListener',
    '  globalThis.pipeline = { framePairing, frameStream, loopbackState, requestLoopback, verifyLoopback, sourceCadence, start, hevcSyncSamples, mseOutput };\n  chrome.runtime.onMessage.addListener'), extensionContext(context, locale));
  return { ...context.pipeline, sockets, requests, copies, copyTargets, video, addVideo, document, window,
    copyOptions, get openFrames() { return openFrames; },
    get panel() { return panel; },
    get outputVideo() { return outputVideo; },
    get sourceBuffer() { return sourceBuffer; },
    render(at = now) { now = at; animation?.(now); },
    presentOutput(tick, at, presentedFrames) {
      now = at;
      present(outputVideo, { mediaTime: tick / 90000, presentedFrames, expectedDisplayTime: now, processingDuration: 0 });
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
