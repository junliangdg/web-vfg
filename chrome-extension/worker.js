const hostName = 'com.webvfg.frames';
const popupUrl = chrome.runtime.getURL('popup.html');
const relayUrl = chrome.runtime.getURL('frame-relay.html');
const corsScriptId = 'webvfg-media-cors';
const resolutionWidths = new Map([[720, 1280], [1080, 1920], [1440, 2560], [2160, 3840]]);
const frameRates = new Set([24, 30, 45, 60]);
const defaultSourceLimits = { resolution: 1440, frameRate: 45 };
let nativePort;
let requestId = 0;
let lifecycle = Promise.resolve();
let following;
const preferencesReady = chrome.storage.local.get({ enabled: false, enabledOrigins: [], showStats: null, sourceLimits: null }).then(preferences => {
  const { resolution, frameRate } = preferences.sourceLimits ?? {};
  preferences.sourceLimits = {
    resolution: resolutionWidths.has(resolution) ? resolution : defaultSourceLimits.resolution,
    frameRate: frameRates.has(frameRate) ? frameRate : defaultSourceLimits.frameRate,
  };
  if (preferences.enabled) following = newTracker(preferences.enabledOrigins);
  return preferences;
});
const pending = new Map();
const streams = new Map();

function frameLimits({ resolution, frameRate }) {
  return { longSide: resolutionWidths.get(resolution), shortSide: resolution, frameRate };
}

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
      request.reject(Error(`无法连接本机后台，请双击安装包里的 Install-Web-VFG.cmd 完成安装。${detail ? ' ' + detail : ''}`));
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

const sitePermission = ({ protocol, hostname }) => `${protocol}//${hostname}/*`;

async function syncCorsScript(preferences) {
  const sites = preferences.enabled ? [...new Set(preferences.enabledOrigins.map(origin => sitePermission(new URL(origin))))] : [];
  const allowed = await Promise.all(sites.map(async site => await chrome.permissions.contains({ origins: [site] }) && site));
  const matches = allowed.filter(Boolean).sort();
  const [registered] = await chrome.scripting.getRegisteredContentScripts({ ids: [corsScriptId] });
  if (!matches.length) {
    if (registered) await chrome.scripting.unregisterContentScripts({ ids: [corsScriptId] });
    return;
  }
  const script = { id: corsScriptId, matches, js: ['media-cors.js'], runAt: 'document_start', allFrames: true };
  if (!registered) await chrome.scripting.registerContentScripts([script]);
  else if (registered.matches.join() !== matches.join()) await chrome.scripting.updateContentScripts([script]);
}

async function findEmbeddedSite(tabId, frames, withheld) {
  const parents = new Map(frames.filter(Boolean).map(frame => [frame.frameId, frame.documentId]));
  const hints = new Map();
  const ranked = await Promise.all(withheld.map(async ({ parentFrameId, url }) => {
    const documentId = parents.get(parentFrameId);
    if (!documentId) return null;
    if (!hints.has(documentId)) {
      hints.set(documentId, chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-embeds' },
        { documentId }).catch(() => []));
    }
    const origin = new URL(url);
    const candidates = await hints.get(documentId);
    const score = Math.max(0, ...(candidates ?? []).filter(frame => frame.origin === origin.origin).map(frame => frame.score));
    return score > 0 ? { site: sitePermission(origin), score } : null;
  }));
  return ranked.filter(Boolean).sort((first, second) => second.score - first.score)[0]?.site;
}

async function inspectTab(tabId, limits, { playingOnly, findEmbedded = false }, tree) {
  tree ??= await chrome.webNavigation.getAllFrames({ tabId });
  const top = tree?.find(frame => frame.frameId === 0);
  if (!top || !/^https?:/.test(top.url)) throw Error('页面不可用。');
  const origin = new URL(top.url).origin;
  const withheld = [];
  const permissions = new Map();
  const frames = await Promise.all(tree.map(async frame => {
    const { documentId, frameId, url } = frame;
    if (!documentId || !/^https?:/.test(url)) return null;
    const frameUrl = new URL(url);
    if (frameUrl.origin !== origin) {
      const site = sitePermission(frameUrl);
      if (!permissions.has(site)) permissions.set(site, chrome.permissions.contains({ origins: [site] }));
      if (!await permissions.get(site)) {
        withheld.push(frame);
        return null;
      }
    }
    const target = { documentId };
    const injected = await chrome.scripting.executeScript({ files: ['media-cors.js', 'frame-player.js'],
      target: { tabId, documentIds: [documentId] } }).catch(() => null);
    if (!injected?.length) return null;
    const info = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-inspect', playingOnly, limits }, target).catch(() => null);
    return info && { ...info, documentId, frameId };
  }));
  const selected = frames.filter(Boolean).sort((first, second) => Number(second.canStop) - Number(first.canStop) ||
    Number(second.canStart) - Number(first.canStart) || Number(!!second.corsRetry) - Number(!!first.corsRetry) ||
    (second.score || 0) - (first.score || 0))[0] ?? {};
  if (findEmbedded && !selected.canStart && !selected.canStop && !selected.corsRetry && withheld.length) {
    return { ...selected, embeddedSite: await findEmbeddedSite(tabId, frames, withheld) };
  }
  return selected;
}

async function start(tabId, { documentId, origin, preferParallel }, replaceSessionId, stats, limits) {
  const target = { documentId };
  const response = await nativeRequest({
    action: 'start', owner: `${tabId}:${documentId}`, origin, replaceSessionId, preferParallel: preferParallel === true,
  });
  if (response.busy) return { busy: true };
  const registration = { tabId, documentId, origin, ticket: response.ticket, port: response.port,
    outputPort: response.outputPort, bufferedPipeline: response.bufferedPipeline === true,
    timeout: setTimeout(() => streams.delete(response.sessionId), 12000) };
  streams.set(response.sessionId, registration);
  try {
    let direct;
    if (response.directTicket) {
      if (response.pageOutputTicket) {
        direct = { port: response.port, ticket: response.directTicket, outputPort: registration.outputPort,
          outputTicket: response.pageOutputTicket, bufferedPipeline: registration.bufferedPipeline };
      } else if (!Number.isInteger(registration.outputPort)) {
        direct = { port: response.port, ticket: response.directTicket };
      }
    }
    const result = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-start',
      sessionId: response.sessionId, direct, playingOnly: true, stats: stats === true, limits }, target);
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

function newTracker(origins) {
  return { tabs: new Map(), sites: new Set(origins), status: '正在等待可读取的视频。' };
}

async function followedSite(tracker, tab) {
  if (!tracker || !tab?.url || !/^https?:/.test(tab.url)) return;
  const url = new URL(tab.url);
  const { origin } = url;
  return tracker.sites.has(origin) && (tracker.tabs.get(tab.id) === origin ||
    await chrome.permissions.contains({ origins: [sitePermission(url)] }));
}

async function followVideo(tracker, preferredTab) {
  if (following !== tracker) return;
  clearTimeout(tracker.timer);
  let watch = false;
  try {
    const tab = preferredTab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    if (!await followedSite(tracker, tab)) return;
    watch = true;
    const tree = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    const top = tree?.find(frame => frame.frameId === 0);
    if (!top || new URL(top.url).origin !== new URL(tab.url).origin) return;
    const preferences = await preferencesReady;
    const limits = frameLimits(preferences.sourceLimits);
    const active = await nativeRequest({ action: 'status' });
    if (active.state === 'stopping') return;
    const current = tree.find(frame => active.owner === `${tab.id}:${frame.documentId}`);
    if (current) {
      if (active.state === 'starting') return;
      const usable = await chrome.tabs.sendMessage(tab.id, { type: 'webvfg-frame-following' }, { documentId: current.documentId }).catch(() => false);
      if (usable) return;
    }
    const candidate = await inspectTab(tab.id, limits, { playingOnly: true }, tree);
    tracker.status = candidate.status || '正在等待可读取的视频。';
    if (!candidate.canStart && !candidate.corsRetry) return;
    if (!preferredTab && !(await chrome.tabs.query({ active: true, lastFocusedWindow: true })).some(front => front.id === tab.id)) return;
    if (candidate.corsRetry) {
      await chrome.tabs.sendMessage(tab.id, { type: 'webvfg-frame-cors', limits }, { documentId: candidate.documentId });
      return;
    }
    await start(tab.id, candidate, active.sessionId, preferences.showStats, limits);
  } catch (error) {
    tracker.status = error.message;
  } finally {
    if (watch && following === tracker) tracker.timer = setTimeout(() => void enqueue(() => followVideo(tracker)), 1600);
  }
}

function wakeFollow() {
  void enqueue(async () => {
    await preferencesReady;
    if (following) await followVideo(following);
  }).catch(() => {});
}

async function handle(message) {
  const preferences = await preferencesReady;
  if (message.type === 'preferences') return { enabled: preferences.enabled, showStats: preferences.showStats, sourceLimits: preferences.sourceLimits };
  if (message.type === 'inspect') return inspectTab(message.tabId, frameLimits(preferences.sourceLimits), { ...message, findEmbedded: true });
  if (message.type === 'status') {
    const tab = following && await chrome.tabs.get(message.tabId).catch(() => null);
    const active = await nativeRequest({ action: 'status' }).catch(error => ({ unavailable: error.message }));
    return { ...active, enabled: preferences.enabled, sourceLimits: preferences.sourceLimits,
      following: !!(await followedSite(following, tab)), followStatus: following?.status };
  }
  if (message.type === 'source-limits') {
    const { resolution = preferences.sourceLimits.resolution, frameRate = preferences.sourceLimits.frameRate } = message;
    if (!resolutionWidths.has(resolution) || !frameRates.has(frameRate)) throw Error('请选择有效的开启阈值。');
    const sourceLimits = { resolution, frameRate };
    await chrome.storage.local.set({ sourceLimits });
    preferences.sourceLimits = sourceLimits;
    const active = nativePort && await nativeRequest({ action: 'status' }).catch(() => null);
    if (active?.owner) {
      const [tabId, documentId] = active.owner.split(':');
      await chrome.tabs.sendMessage(Number(tabId), { type: 'webvfg-frame-limits', limits: frameLimits(sourceLimits) }, { documentId }).catch(() => {});
    }
    if (following) wakeFollow();
    return { sourceLimits };
  }
  if (message.type === 'follow') {
    const tab = await chrome.tabs.get(message.tabId);
    if (!/^https?:/.test(tab.url || '')) throw Error('此页面无法检测网页视频。');
    const origin = new URL(tab.url).origin;
    const enabledOrigins = [...new Set([...preferences.enabledOrigins, origin])];
    await chrome.storage.local.set({ enabled: true, enabledOrigins });
    preferences.enabled = true;
    preferences.enabledOrigins = enabledOrigins;
    following ??= newTracker(enabledOrigins);
    following.sites.add(origin);
    following.tabs.set(tab.id, origin);
    await syncCorsScript(preferences).catch(() => {});
    await followVideo(following, tab);
    return {};
  }
  if (message.type === 'stats') {
    if (message.migrate && preferences.showStats !== null) return { showStats: preferences.showStats };
    const enabled = message.enabled === true;
    await chrome.storage.local.set({ showStats: enabled });
    preferences.showStats = enabled;
    const active = nativePort && await nativeRequest({ action: 'status' }).catch(() => null);
    if (active?.owner) {
      const [tabId, documentId] = active.owner.split(':');
      await chrome.tabs.sendMessage(Number(tabId), { type: 'webvfg-frame-stats', enabled }, { documentId }).catch(() => {});
    }
    return { showStats: enabled };
  }
  if (message.type === 'stop') {
    await chrome.storage.local.set({ enabled: false });
    preferences.enabled = false;
    clearTimeout(following?.timer);
    following = undefined;
    await syncCorsScript(preferences).catch(() => {});
    const active = await nativeRequest({ action: 'status' }).catch(() => null);
    return active?.sessionId ? nativeRequest({ action: 'stop', sessionId: active.sessionId }) : {};
  }
  throw Error('不支持的操作。');
}

chrome.tabs.onRemoved.addListener(tabId => { following?.tabs.delete(tabId); });
chrome.tabs.onActivated.addListener(wakeFollow);
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (tab.active && change.status === 'complete') wakeFollow();
});
chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) wakeFollow();
});
chrome.runtime.onStartup.addListener(wakeFollow);
function refreshCorsPermissions() {
  void enqueue(async () => syncCorsScript(await preferencesReady)).catch(() => {});
  wakeFollow();
}
chrome.runtime.onInstalled.addListener(refreshCorsPermissions);
chrome.permissions.onAdded.addListener(refreshCorsPermissions);
chrome.permissions.onRemoved.addListener(refreshCorsPermissions);
wakeFollow();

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
      reply({ port: registration.port, ticket: registration.ticket, outputPort: registration.outputPort,
        splitFrames: Number.isInteger(registration.outputPort), bufferedPipeline: registration.bufferedPipeline });
    }, () => reply());
    return true;
  }
  if (sender.url !== popupUrl) return;
  const operation = message.type === 'status' || message.type === 'inspect' ? handle(message) : enqueue(() => handle(message));
  operation.then(reply, error => reply({ error: error.message }));
  return true;
});
