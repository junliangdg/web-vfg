const hostName = 'com.webvfg.frames';
const popupUrl = chrome.runtime.getURL('popup.html');
const relayUrl = chrome.runtime.getURL('frame-relay.html');
let nativePort;
let requestId = 0;
let lifecycle = Promise.resolve();
let following;
const pending = new Map();
const streams = new Map();

function connect() {
  const port = chrome.runtime.connectNative(hostName);
  port.onMessage.addListener(message => {
    const request = pending.get(message.requestId);
    if (!request) return;
    pending.delete(message.requestId);
    clearTimeout(request.timer);
    if (message.error) request.reject(Error(message.error));
    else request.resolve(message);
  });
  port.onDisconnect.addListener(() => {
    const detail = chrome.runtime.lastError?.message;
    if (nativePort !== port) return;
    nativePort = undefined;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(Error(`无法连接本机后台，请运行 install-native-host.ps1。${detail ? ' ' + detail : ''}`));
    }
    pending.clear();
  });
  return port;
}

function nativeRequest(message) {
  return new Promise((resolve, reject) => {
    nativePort ??= connect();
    const id = ++requestId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Error('本机后台未响应，请重新打开扩展。'));
    }, 8000);
    pending.set(id, { resolve, reject, timer });
    try {
      nativePort.postMessage({ ...message, requestId: id });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

async function inspectTab(tabId, { vsr, hdr, playingOnly } = {}, tree) {
  tree ??= await chrome.webNavigation.getAllFrames({ tabId });
  const top = tree?.find(frame => frame.frameId === 0);
  if (!top || !/^https?:/.test(top.url)) throw Error('页面不可用。');
  const origin = new URL(top.url).origin;
  const eligible = tree.filter(frame => frame.documentId && URL.canParse(frame.url) && new URL(frame.url).origin === origin);
  const frames = await Promise.all(eligible.map(async ({ documentId }) => {
    const target = { documentId };
    const injected = await chrome.scripting.executeScript({ files: ['frame-player.js'], target: { tabId, documentIds: [documentId] } }).catch(() => null);
    if (!injected?.length) return null;
    const info = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-inspect', vsr, hdr, playingOnly }, target).catch(() => null);
    return info && { ...info, documentId };
  }));
  return frames.filter(Boolean).sort((first, second) => Number(second.canStop) - Number(first.canStop) ||
    Number(second.canStart) - Number(first.canStart) || (second.score || 0) - (first.score || 0))[0] ?? {};
}

async function start(message) {
  const { tabId, documentId, replaceSessionId, vsr, hdr, losslessHevc, stats } = message;
  if (!Number.isInteger(tabId) || typeof documentId !== 'string') throw Error('播放器页面已改变。');
  const target = { documentId };
  const options = { vsr: vsr === true, hdr: hdr === true };
  const video = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-inspect', checkReadability: true,
    playingOnly: message.playingOnly, ...options }, target);
  if (!video?.canStart) throw Error(video?.status || '播放器已改变，请重新播放后再试。');
  const response = await nativeRequest({
    action: 'start', owner: `${tabId}:${documentId}`, origin: video.origin, replaceSessionId, ...options,
    dynamic: true,
  });
  if (response.busy) return { busy: true };
  const registration = { tabId, documentId, origin: video.origin, ticket: response.ticket, port: response.port,
    timeout: setTimeout(() => streams.delete(response.sessionId), 12000) };
  streams.set(response.sessionId, registration);
  try {
    const result = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-start',
      sessionId: response.sessionId, dynamic: true, playingOnly: message.playingOnly,
      losslessHevc: losslessHevc === true && !vsr && !hdr, stats: stats === true }, target);
    if (!result || result.error) throw Error(result?.error || '播放器已改变，请重试。');
    return { status: result.status };
  } catch (error) {
    clearTimeout(registration.timeout);
    streams.delete(response.sessionId);
    await nativeRequest({ action: 'stop', sessionId: response.sessionId }).catch(() => {});
    throw error;
  }
}

function enqueue(callback) {
  const operation = lifecycle.then(callback);
  lifecycle = operation.catch(() => {});
  return operation;
}

async function followedSite(tracker, tab) {
  if (!tracker || !tab?.url || !/^https?:/.test(tab.url)) return;
  const { origin, protocol, hostname } = new URL(tab.url);
  const options = tracker.sites.get(origin);
  if (options && (tracker.tabs.get(tab.id) === origin ||
      await chrome.permissions.contains({ origins: [`${protocol}//${hostname}/*`] }))) return options;
}

async function followVideo(tracker, preferredTab) {
  if (following !== tracker) return;
  try {
    const tab = preferredTab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    const options = await followedSite(tracker, tab);
    if (!options) return;
    const tree = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    const top = tree?.find(frame => frame.frameId === 0);
    if (!top || new URL(top.url).origin !== new URL(tab.url).origin) return;
    const active = await nativeRequest({ action: 'status' });
    if (active.state === 'stopping') return;
    const current = tree.find(frame => active.owner === `${tab.id}:${frame.documentId}`);
    if (current) {
      if (active.state === 'starting') return;
      const usable = await chrome.tabs.sendMessage(tab.id, { type: 'webvfg-frame-following' }, { documentId: current.documentId }).catch(() => false);
      if (usable) return;
    }
    const candidate = await inspectTab(tab.id, { ...options, playingOnly: true }, tree);
    tracker.status = candidate.status || '正在等待可读取的视频。';
    if (!candidate.canStart) return;
    if (!preferredTab && !(await chrome.tabs.query({ active: true, lastFocusedWindow: true })).some(front => front.id === tab.id)) return;
    await start({ tabId: tab.id, documentId: candidate.documentId, replaceSessionId: active.sessionId, playingOnly: true, ...options });
  } catch (error) {
    tracker.status = error.message;
  } finally {
    if (following === tracker) setTimeout(() => void enqueue(() => followVideo(tracker)), 1600);
  }
}

async function handle(message) {
  if (message.type === 'inspect') return inspectTab(message.tabId, message);
  if (message.type === 'status') {
    const active = await nativeRequest({ action: 'status' });
    const tab = following && await chrome.tabs.get(message.tabId).catch(() => null);
    const followOptions = await followedSite(following, tab);
    return { ...active, following: !!followOptions, followOptions, followStatus: following?.status };
  }
  if (message.type === 'follow') {
    const tab = await chrome.tabs.get(message.tabId);
    if (!/^https?:/.test(tab.url || '')) throw Error('此页面无法检测网页视频。');
    const origin = new URL(tab.url).origin;
    following = { tabs: new Map(following?.tabs), sites: new Map(following?.sites), status: '正在等待可读取的视频。' };
    following.tabs.set(tab.id, origin);
    following.sites.set(origin, { vsr: message.vsr === true, hdr: message.hdr === true,
      stats: message.stats === true,
      losslessHevc: message.losslessHevc === true && !message.vsr && !message.hdr });
    await followVideo(following, tab);
    return {};
  }
  if (message.type === 'stats') {
    const tab = await chrome.tabs.get(message.tabId);
    const options = await followedSite(following, tab);
    const enabled = message.enabled === true;
    if (options) options.stats = enabled;
    if (!nativePort) return {};
    const active = await nativeRequest({ action: 'status' });
    if (active.owner?.startsWith(`${tab.id}:`)) {
      const documentId = active.owner.slice(String(tab.id).length + 1);
      await chrome.tabs.sendMessage(tab.id, { type: 'webvfg-frame-stats', enabled }, { documentId }).catch(() => {});
    }
    return {};
  }
  if (message.type === 'stop') {
    following = undefined;
    const active = await nativeRequest({ action: 'status' });
    return nativeRequest({ action: 'stop', sessionId: active.sessionId });
  }
  throw Error('不支持的操作。');
}

chrome.tabs.onRemoved.addListener(tabId => { following?.tabs.delete(tabId); });

chrome.runtime.onConnect.addListener(channel => {
  const prefix = 'webvfg-frames:';
  if (!channel.name.startsWith(prefix)) return;
  const sessionId = channel.name.slice(prefix.length);
  const registration = streams.get(sessionId);
  if (!registration || channel.sender?.tab?.id !== registration.tabId ||
      channel.sender.documentId !== registration.documentId) {
    channel.disconnect();
    return;
  }
  streams.delete(sessionId);
  clearTimeout(registration.timeout);
  const url = `ws://127.0.0.1:${registration.port}/frames?ticket=${encodeURIComponent(registration.ticket)}`;
  const socket = new WebSocket(url);
  socket.binaryType = 'blob';
  let connected = true;
  let profileId;
  let serverProfiling = false;
  const post = message => { if (connected) channel.postMessage(message); };

  socket.onopen = () => post({ type: 'open' });
  socket.onmessage = event => post({ type: 'frame', data: event.data,
    ...(profileId !== undefined && typeof event.data !== 'string' ? { socketAt: performance.timeOrigin + performance.now() } : {}) });
  socket.onerror = () => post({ type: 'error' });
  socket.onclose = event => post({ type: 'close', code: event.code });
  channel.onMessage.addListener(data => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (data?.type === 'diagnostic-start' || data?.type === 'diagnostic-stop') {
      profileId = data.type === 'diagnostic-start' ? data.id : undefined;
      const enabled = profileId !== undefined && data.server === true;
      if (enabled !== serverProfiling) {
        socket.send(JSON.stringify({ type: 'profile', enabled }));
        serverProfiling = enabled;
      }
    }
    else if (typeof data === 'string') socket.send(data);
    else if (data instanceof ArrayBuffer) {
      if (profileId === undefined) return socket.send(data);
      const socketAt = performance.timeOrigin + performance.now();
      socket.send(data);
      post({ type: 'diagnostic-input', id: profileId++, socketAt, sendMs: performance.timeOrigin + performance.now() - socketAt });
    }
  });
  channel.onDisconnect.addListener(() => {
    connected = false;
    socket.close();
    void nativeRequest({ action: 'stop', sessionId }).catch(() => {});
  });
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.url === relayUrl && message.type === 'frame-relay') {
    const registration = streams.get(message.sessionId);
    if (!registration || registration.tabId !== sender.tab?.id || !(sender.frameId > 0) ||
        registration.origin !== message.parentOrigin) return;
    // webNavigation omits extension documents. Validate the live player document and the private session ID instead.
    chrome.webNavigation.getFrame({ tabId: registration.tabId, documentId: registration.documentId }).then(frame => {
      if (frame?.documentLifecycle !== 'active' || registration.bridge ||
          streams.get(message.sessionId) !== registration) return reply();
      registration.bridge = true;
      reply({ port: registration.port, ticket: registration.ticket });
    }, () => reply());
    return true;
  }
  if (sender.url !== popupUrl) return;
  const operation = message.type === 'status' || message.type === 'inspect' ? handle(message) : enqueue(() => handle(message));
  operation.then(reply, error => reply({ error: error.message }));
  return true;
});
