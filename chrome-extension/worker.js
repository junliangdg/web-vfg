const hostName = 'com.webvfg.frames';
const popupUrl = chrome.runtime.getURL('popup.html');
const resolutionWidths = new Map([[720, 1280], [1080, 1920], [1440, 2560], [2160, 3840]]);
const frameRates = new Set([24, 30, 45, 60]);
const defaultSourceLimits = { resolution: 1440, frameRate: 45 };
const hlsPlaylistTypes = ['application', 'audio'].flatMap(group =>
  ['vnd.apple.mpegurl', 'x-mpegurl', 'mpegurl'].map(type => `${group}/${type}`));
const dnrUrlOperators = /[*^|\\]/;
const keyCorsHeaderExclusions = ['access-control-allow-origin', 'access-control-allow-credentials', 'location'];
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
const socketAttempts = new Map();
const mediaRules = new Map();
class MediaCorsError extends Error {}
let nextMediaRuleId = 0;
// A restarted worker cannot authenticate release messages for rules installed by its prior instance.
const mediaRulesReady = chrome.declarativeNetRequest.getSessionRules().then(rules =>
  rules.length ? chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map(rule => rule.id) }) : undefined);
void mediaRulesReady.catch(() => {});

chrome.webRequest.onErrorOccurred.addListener(({ tabId, url, error }) => {
  if (error === 'net::ERR_ABORTED' || !/^net::ERR_[A-Z0-9_]+$/.test(error)) return;
  const endpoint = new URL(url);
  const attempt = socketAttempts.get(endpoint.searchParams.get('ticket'));
  if (attempt?.tabId === tabId && String(attempt.port) === endpoint.port && attempt.path === endpoint.pathname) {
    attempt.error = error;
  }
}, { urls: ['ws://127.0.0.1/*'], types: ['websocket'] });

const scopedMediaRequests = { urls: ['https://*/*'], types: ['media'] };
function observedMediaRule({ tabId, documentId }) {
  const rule = mediaRules.get(tabId);
  if (rule?.observing && rule.documentId === documentId) return rule;
}

chrome.webRequest.onBeforeRedirect.addListener(details => {
  const rule = observedMediaRule(details);
  if (rule?.address === details.url) rule.response.redirectStatus = details.statusCode;
}, scopedMediaRequests);
chrome.webRequest.onHeadersReceived.addListener(details => {
  const rule = observedMediaRule(details);
  if (!rule) return;
  const { statusCode, responseHeaders = [] } = details;
  if (details.type === 'xmlhttprequest') {
    if (rule.playlistRequest?.address === details.url) rule.playlistRequest.status = statusCode;
    return;
  }
  const { response } = rule;
  if (rule.address !== details.url) {
    if (!rule.keys?.has(details.url)) return;
    if (statusCode >= 400) response.keyHttpError = statusCode;
    if (statusCode >= 200 && statusCode < 300) {
      const headers = new Map(responseHeaders.map(({ name, value }) => [name.toLowerCase(), value]));
      if (!headers.has('access-control-allow-origin')) {
        (response.keyResponsesMissingOrigin ??= new Map()).set(details.requestId, details.url);
        const type = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
        const size = headers.get('content-length')?.trim();
        if (type === 'application/octet-stream' && size === '16' && keyCorsHeaderExclusions.every(header => !headers.has(header))) {
          (response.keyResponsesEligibleForPatch ??= new Set()).add(details.requestId);
        }
      }
    }
    return;
  }
  const headers = new Map(responseHeaders.map(({ name, value }) => [name.toLowerCase(), value]));
  if (statusCode < 200 || statusCode >= 300) {
    if (statusCode >= 300 && statusCode < 400 && headers.has('location')) response.redirectStatus = statusCode;
    if (statusCode >= 400) response.httpError = statusCode;
    return;
  }
  const origin = headers.get('access-control-allow-origin');
  const credentials = headers.get('access-control-allow-credentials');
  response.sawResponse = true;
  if (statusCode === 206 && !/^bytes \d+-\d+\/(?:\d+|\*)$/i.test(headers.get('content-range') ?? '')) response.invalidRange = true;
  const allowsCredentials = credentials === 'true' && (!headers.has('access-control-allow-origin') || origin === rule.origin);
  if (allowsCredentials) response.credentialsAllowed = true;
  if (origin === rule.origin || origin === '*') return;
  if (headers.has('access-control-allow-origin')) response.otherOrigin = true;
  if (headers.has('access-control-allow-credentials') && !allowsCredentials) response.otherCredentials = true;
}, { ...scopedMediaRequests, types: ['media', 'xmlhttprequest'] }, ['responseHeaders', 'extraHeaders']);
chrome.webRequest.onResponseStarted.addListener(details => {
  const rule = observedMediaRule(details);
  if (rule?.address !== details.url || details.statusCode < 200 || details.statusCode >= 300) return;
  const headers = new Map(details.responseHeaders?.map(({ name, value }) => [name.toLowerCase(), value]));
  const origin = headers.get('access-control-allow-origin');
  if (origin !== rule.origin && origin !== '*') return;
  rule.response.corsResponseStarted = true;
  const type = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (type === 'text/html' || type === 'application/json') rule.response.documentType = type;
  if (hlsPlaylistTypes.includes(type)) rule.hls = true;
}, scopedMediaRequests, ['responseHeaders', 'extraHeaders']);
chrome.webRequest.onErrorOccurred.addListener(details => {
  const rule = observedMediaRule(details);
  if (!rule || details.error === 'net::ERR_ABORTED' || !/^net::ERR_[A-Z0-9_]+$/.test(details.error)) return;
  if (rule.address === details.url) rule.response.error = details.error;
  if (rule.keys?.has(details.url)) {
    rule.response.keyError = details.error;
    if (details.error === 'net::ERR_FAILED' && rule.response.keyResponsesMissingOrigin?.get(details.requestId) === details.url) {
      (rule.response.keyMissingOrigin ??= new Set()).add(details.url);
      if (rule.response.keyResponsesEligibleForPatch?.has(details.requestId)) {
        (rule.response.keyPatchCandidates ??= new Set()).add(details.url);
      }
    }
  }
}, scopedMediaRequests);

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

async function findEmbeddedSite(tabId, tree, frames, withheld) {
  const parents = new Map(frames.filter(Boolean).map(frame => [frame.frameId, frame.documentId]));
  const children = new Map();
  for (const { parentFrameId } of tree) children.set(parentFrameId, (children.get(parentFrameId) ?? 0) + 1);
  const hints = new Map();
  const ranked = await Promise.all(withheld.map(async ({ parentFrameId, url }) => {
    const documentId = parents.get(parentFrameId);
    if (!documentId) return null;
    if (!hints.has(documentId)) {
      hints.set(documentId, chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-embeds' },
        { documentId }).catch(() => []));
    }
    const origin = new URL(url);
    const candidates = (await hints.get(documentId)) ?? [];
    const visible = candidates.filter(frame => frame.origin === origin.origin);
    // A single child can navigate away from the origin in the iframe's src attribute.
    const matches = visible.length === 0 && candidates.length === 1 && children.get(parentFrameId) === 1 ? candidates : visible;
    const score = Math.max(0, ...matches.map(frame => frame.score));
    return score > 0 ? { site: sitePermission(origin), score } : null;
  }));
  return ranked.filter(Boolean).sort((first, second) => second.score - first.score)[0]?.site;
}

async function inspectTab(tabId, limits, { playingOnly, retryFailed = false, findEmbedded = false }, tree) {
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
    const injected = await chrome.scripting.executeScript({ files: ['media-cors.js', 'frame-player.js'], world: 'ISOLATED',
      target: { tabId, documentIds: [documentId] } }).catch(() => null);
    if (!injected?.length) return null;
    const info = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-inspect', playingOnly, limits, retryFailed }, target).catch(() => null);
    return info && { ...info, origin: frameUrl.origin, documentId, frameId };
  }));
  const selected = frames.filter(Boolean).sort((first, second) => Number(second.canStop) - Number(first.canStop) ||
    Number(second.canStart) - Number(first.canStart) || Number(!!second.corsRetry) - Number(!!first.corsRetry) ||
    (second.score || 0) - (first.score || 0))[0] ?? {};
  if (findEmbedded && (selected.canStart || selected.corsRetry || selected.corsFailed || selected.startFailed)) {
    const loopback = await checkLoopback(tabId, origin, selected, following?.loopbackProbes.get(tabId));
    const failure = following?.loopbackFailures.get(tabId);
    if (loopback?.state === 'prompt' && failure?.topDocumentId === top.documentId && failure.documentId === selected.documentId) {
      loopback.status = failure.status;
    }
    const { patchAddress, ...info } = selected;
    return { ...info, loopback, mediaPatchSite: patchAddress && sitePermission(new URL(patchAddress)) };
  }
  if (findEmbedded && !selected.canStop && withheld.length) {
    return { ...selected, embeddedSite: await findEmbeddedSite(tabId, tree, frames, withheld) };
  }
  if (!selected.documentId) return { status: '无法检查当前播放器。请刷新页面并确认 Chrome 已允许 Web VFG 访问本站。' };
  return selected;
}

async function checkLoopback(tabId, topOrigin, { documentId, origin }, probe) {
  const state = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-loopback' }, { documentId }).catch(() => undefined);
  if (state === 'granted' || (state === 'prompt' && probe?.documentId === documentId && probe.native === nativePort)) return;
  let reason, settingsSite;
  if (state === 'prompt' || state === 'denied') {
    reason = state === 'prompt' ? `点击「增强当前视频」，按 Chrome 提示允许 ${topOrigin} 访问此设备。` :
      `请在 Chrome 站点设置中允许 ${topOrigin} 的回环网络访问。`;
    if (origin !== topOrigin) reason = `播放器来自 ${origin}。${reason}`;
    settingsSite = topOrigin;
  } else if (state === 'policy-blocked') {
    reason = `网页权限策略禁止 ${origin} 访问回环网络。`;
    if (origin !== topOrigin) reason += '可尝试在独立标签页打开嵌入播放器。';
  } else if (state === 'insecure') {
    reason = `Chrome 将 ${origin} 的播放器视为不安全上下文。请尝试通过 HTTPS 打开。`;
  } else if (state === 'unsupported') {
    reason = '当前 Chrome 无法查询回环网络权限。';
  } else {
    reason = '播放器文档已变化，正在重新检测。';
  }
  return { state, status: `${reason}当前继续播放原视频。`, settingsSite };
}

async function removeMediaRule(tabId, restore = false) {
  const rule = mediaRules.get(tabId);
  if (!rule) return;
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rule.ids });
  mediaRules.delete(tabId);
  if (restore) {
    await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-unpatch-cors', ruleToken: rule.token },
      { documentId: rule.documentId }).catch(() => {});
  }
}

function mediaProbeFailure({ response, hls, hlsFailure, keys, keyRuleFailure }, stage, mediaError) {
  if (response.redirectStatus) return `媒体返回 HTTP ${response.redirectStatus} 重定向，规则只匹配原地址。`;
  if (response.httpError) return `媒体服务器返回 HTTP ${response.httpError}。`;
  if (response.otherOrigin) return '媒体已返回不同的 CORS 来源，扩展保留了原响应头。';
  if (response.otherCredentials) return '媒体已有凭据 CORS 响应头，扩展未改写该响应。';
  if (response.invalidRange) return '媒体服务器返回了不完整的 HTTP 206 分段信息。';
  if (response.keyHttpError) return `HLS 密钥服务器返回 HTTP ${response.keyHttpError}。`;
  if (response.keyMissingOrigin?.size) return `HLS 密钥响应缺少 Access-Control-Allow-Origin，Chrome 无法读取密钥。${keyRuleFailure ?? ''}`;
  if (response.keyError) return `Chrome 未能读取 HLS 密钥（${response.keyError}）。密钥请求依赖站点的访问权限与 CORS 响应。`;
  if (response.error) return `Chrome 报告 ${response.error}。`;
  if (stage === 'encrypted') return '试读遇到受保护的视频。';
  if (stage === 'frame') return '视频已加载，但未能读取解码帧。';
  if (hlsFailure) return hlsFailure;
  if (keys?.size && (mediaError === 4 || stage === 'timeout')) return '加密 HLS 试读失败，请检查密钥请求的 HTTP 状态与 CORS 响应。';
  if (stage === 'seek') return '视频已加载，但未能读取当前播放位置。';
  if (stage === 'timeout') return '等待可读媒体数据超时。';
  if (mediaError === 3) return 'Chrome 无法解码视频（MediaError 3）。';
  if (response.documentType) return `Chrome 收到了 ${response.documentType} 响应，试读未取得视频。`;
  if (hls && mediaError === 4 && response.corsResponseStarted) return 'Chrome 收到了 HLS 入口响应，但未能完成清单或分片的加载（MediaError 4）。';
  if (!response.sawResponse) return '未观察到这个地址的有效媒体响应。';
  if (response.corsResponseStarted && mediaError === 4) return 'Chrome 已收到带允许来源的响应，但无法将其加载为视频（MediaError 4）。';
  if (mediaError === 4) return 'Chrome 未能加载此媒体（MediaError 4）。';
  return '试读未取得可用画面。';
}

async function mediaRuleCondition(tabId, player, address, resourceType) {
  let filter = { urlFilter: `|${address}|` };
  // DNR interprets these characters as operators even inside an anchored URL filter.
  if (dnrUrlOperators.test(address)) {
    const regexFilter = '^' + address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
    const { isSupported } = await chrome.declarativeNetRequest.isRegexSupported({ regex: regexFilter, isCaseSensitive: true });
    if (!isSupported) throw new MediaCorsError('Chrome 无法精确匹配其中一个媒体地址。');
    filter = { regexFilter };
  }
  // The request filter uses the hostname. The response allows only the exact player origin.
  return { ...filter, isUrlFilterCaseSensitive: true, tabIds: [tabId], initiatorDomains: [player.hostname],
    resourceTypes: [resourceType], requestMethods: ['get'] };
}

async function makeMediaRule(tabId, player, address, forHlsKey = false) {
  const condition = await mediaRuleCondition(tabId, player, address, 'media');
  const excludedResponseHeaders = forHlsKey ? keyCorsHeaderExclusions.map(header => ({ header })) : [
    { header: 'access-control-allow-origin' },
    { header: 'access-control-allow-credentials', excludedValues: ['true'] }, { header: 'location' },
  ];
  if (forHlsKey) {
    // excludedResponseHeaders conditions take precedence over any positive match.
    condition.responseHeaders = [{ header: 'content-length', values: ['16'] }];
    excludedResponseHeaders.push({ header: 'content-type', excludedValues: ['application/octet-stream', 'application/octet-stream;*'] });
  }
  return { id: ++nextMediaRuleId, action: { type: 'modifyHeaders', responseHeaders: [
    { header: 'access-control-allow-origin', operation: 'set', value: player.origin },
  ] }, condition: { ...condition, excludedResponseHeaders } };
}

async function makeHlsMediaRules(tabId, player, addresses, forHlsKey = false) {
  const dnr = chrome.declarativeNetRequest;
  const installed = await dnr.getSessionRules();
  const remaining = dnr.MAX_NUMBER_OF_SESSION_RULES - installed.length;
  if (addresses.size > remaining) {
    const resources = forHlsKey ? 'HLS 密钥' : 'HLS 分片和子清单';
    throw new MediaCorsError(`${resources}需要 ${addresses.size} 条规则，Chrome 会话规则仅剩 ${remaining} 条。`);
  }
  const regexCount = [...addresses].filter(address => dnrUrlOperators.test(address)).length;
  const remainingRegex = dnr.MAX_NUMBER_OF_REGEX_RULES - installed.filter(entry => entry.condition.regexFilter).length;
  if (regexCount > remainingRegex) {
    throw new MediaCorsError(`HLS 地址需要 ${regexCount} 条正则规则，Chrome 会话正则规则仅剩 ${remainingRegex} 条。`);
  }
  return Promise.all([...addresses].map(address => makeMediaRule(tabId, player, address, forHlsKey)));
}

async function installHlsMediaRules(tabId, rule, addresses, forHlsKey = false) {
  const rules = await makeHlsMediaRules(tabId, new URL(rule.origin), addresses, forHlsKey);
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: rule.frameId });
  if (frame?.documentId !== rule.documentId || (frame.documentLifecycle && frame.documentLifecycle !== 'active')) return false;
  if (rules.length) await chrome.declarativeNetRequest.updateSessionRules({ addRules: rules });
  rule.ids.push(...rules.map(entry => entry.id));
  return true;
}

// This function also runs in the player's isolated world via scripting.executeScript.
async function requestHlsPlaylist(address, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { failure: 'timeout' };
  const signal = AbortSignal.timeout(remaining);
  let response;
  try {
    // Chrome's native HLS loader requests the playlist from byte zero.
    response = await fetch(address, { credentials: 'omit', redirect: 'manual', cache: 'no-store', signal,
      headers: { Range: 'bytes=0-' } });
  } catch {
    return { failure: signal.aborted ? 'timeout' : 'network' };
  }
  try {
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      return { failure: 'redirect' };
    }
    if (!response.ok) return { status: response.status };
    if (!response.body) return { failure: 'empty' };
    if (response.status === 206) {
      const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') ?? '');
      if (!range || Number(range[1]) + 1 !== Number(range[2])) return { failure: 'range' };
    }
    const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType === 'text/html' || contentType === 'application/xhtml+xml') return { failure: 'html' };
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let text = '';
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > 512 * 1024) return { failure: 'size' };
      text += decoder.decode(chunk, { stream: true });
    }
    return { text: text + decoder.decode() };
  } catch {
    return { failure: signal.aborted ? 'timeout' : 'body' };
  } finally {
    if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
  }
}

async function requestHlsPlaylistInPlayer(tabId, rule, address, deadline) {
  const player = new URL(rule.origin);
  const condition = await mediaRuleCondition(tabId, player, address, 'xmlhttprequest');
  condition.responseHeaders = [{ header: 'content-type', values: hlsPlaylistTypes.flatMap(type => [type, `${type};*`]) }];
  const rules = [{ id: ++nextMediaRuleId, action: { type: 'modifyHeaders', responseHeaders: [
    { header: 'access-control-allow-origin', operation: 'set', value: player.origin },
  ] }, condition: { ...condition, excludedResponseHeaders: [
    { header: 'access-control-allow-origin' }, { header: 'access-control-allow-credentials' }, { header: 'location' },
  ] } }, { id: ++nextMediaRuleId, action: { type: 'modifyHeaders', responseHeaders: [
    { header: 'access-control-expose-headers', operation: 'append', value: 'Content-Range' },
  ] }, condition: { ...condition, excludedResponseHeaders: [{ header: 'location' }] } }];
  const ids = rules.map(entry => entry.id);
  const dnr = chrome.declarativeNetRequest;
  await dnr.updateSessionRules({ addRules: rules });
  rule.ids.push(...ids);
  const observed = { address };
  rule.playlistRequest = observed;
  try {
    const [injection] = await chrome.scripting.executeScript({ world: 'ISOLATED',
      target: { tabId, documentIds: [rule.documentId] }, func: requestHlsPlaylist, args: [address, deadline] });
    const result = injection?.result ?? { failure: 'network' };
    if (result.failure === 'network' && observed.status >= 400) return { status: observed.status };
    return result;
  } finally {
    delete rule.playlistRequest;
    await dnr.updateSessionRules({ removeRuleIds: ids });
    rule.ids = rule.ids.filter(id => !ids.includes(id));
  }
}

async function readHlsPlaylist(address, label, deadline, requestInPlayer) {
  let result = await requestHlsPlaylist(address, deadline);
  if (result.status === 403 && requestInPlayer) {
    try {
      result = await requestInPlayer(address, deadline);
    } catch {
      throw new MediaCorsError(`${label}的后台请求返回 HTTP 403，未能在播放器页面完成重试。`);
    }
    if (result.failure === 'network') throw new MediaCorsError(`${label}的后台请求返回 HTTP 403，播放器页面也无法读取。`);
    if (result.status === 403) throw new MediaCorsError(`${label}在播放器页面重试后仍返回 HTTP 403。`);
  }
  if (typeof result.text === 'string') return result.text;
  if (result.status) throw new MediaCorsError(`${label}返回 HTTP ${result.status}。`);
  const reasons = {
    timeout: '读取超时。', network: '请求失败，未收到 HTTP 响应。', redirect: '请求发生重定向，无法确认重定向后的清单地址。',
    empty: '响应没有正文。', range: '仅返回了部分内容（HTTP 206）。', html: '返回 HTML 页面。',
    size: '正文超过 512 KiB。', body: '正文读取失败或编码无效。',
  };
  throw new MediaCorsError(`${label}${reasons[result.failure] ?? '读取失败。'}`);
}

function hlsAttributes(value) {
  return new Map([...value.matchAll(/(?:^|,)([A-Z0-9-]+)=("[^"]*"|[^,"]+)/g)]
    .map(([, key, entry]) => [key, entry]));
}

async function hlsResources(address, requestInPlayer) {
  const cdnOrigin = new URL(address).origin;
  const playlists = new Set([address]);
  const segments = new Set();
  const keys = new Set();
  const media = new Set();
  // The already installed rule for the entry playlist also occupies a slot.
  const maxMediaRules = chrome.declarativeNetRequest.MAX_NUMBER_OF_SESSION_RULES - 1;
  const deadline = Date.now() + 5000;
  function addUrl(urls, raw, base) {
    const resolved = URL.parse(raw, base);
    if (resolved?.protocol !== 'https:' || resolved.username || resolved.password || resolved.hash || raw.includes('{$')) {
      throw new MediaCorsError('HLS 清单中有无法精确匹配的地址。');
    }
    if (urls !== keys && resolved.origin !== cdnOrigin) {
      throw new MediaCorsError('HLS 子清单、初始化分片或媒体分片来自另一个来源。');
    }
    urls.add(resolved.href);
    if (urls !== keys && resolved.href !== address) {
      media.add(resolved.href);
      if (media.size > maxMediaRules) {
        throw new MediaCorsError(`HLS 分片和子清单超过 Chrome 会话的 ${maxMediaRules} 条附加规则上限。`);
      }
    }
  }
  // Set iteration also visits variant and audio playlists discovered in the current playlist.
  for (const playlist of playlists) {
    const label = playlist === address ? 'HLS 入口清单' : 'HLS 子清单';
    if (keys.has(playlist)) throw new MediaCorsError('HLS 清单与密钥声明使用了同一个地址。');
    const lines = (await readHlsPlaylist(playlist, label, deadline, requestInPlayer)).split(/\r?\n/).map(line => line.trim());
    if (lines[0] !== '#EXTM3U') throw new MediaCorsError(`${label}响应缺少 #EXTM3U。`);
    let nextUrl;
    let hasVariants = false;
    let hasSegments = false;
    let ended = false;
    for (const line of lines.slice(1)) {
      if (!line) continue;
      if (line[0] !== '#') {
        if (!nextUrl) throw new MediaCorsError(`${label}包含未关联到媒体条目的地址。`);
        addUrl(nextUrl, line, playlist);
        nextUrl = undefined;
        continue;
      }
      const colon = line.indexOf(':');
      const tag = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1);
      if (tag === '#EXT-X-DEFINE') throw new MediaCorsError('HLS 清单使用了变量地址。');
      if (tag === '#EXT-X-KEY' || tag === '#EXT-X-SESSION-KEY') {
        const attrs = hlsAttributes(value);
        const method = attrs.get('METHOD');
        const format = attrs.get('KEYFORMAT');
        const uri = attrs.get('URI');
        if (tag === '#EXT-X-KEY' && method === 'NONE' && attrs.size === 1) continue;
        if (method !== 'AES-128' || (format && format !== '"identity"') || !uri?.startsWith('"') || uri.length <= 2) {
          throw new MediaCorsError('HLS 清单声明了不支持的加密方式。');
        }
        addUrl(keys, uri.slice(1, -1), playlist);
      }
      if (tag === '#EXT-X-ENDLIST') ended = true;
      if (tag === '#EXT-X-STREAM-INF' || tag === '#EXTINF') {
        if (nextUrl) throw new MediaCorsError(`${label}中的媒体条目缺少地址。`);
        hasVariants ||= tag === '#EXT-X-STREAM-INF';
        hasSegments ||= tag === '#EXTINF';
        nextUrl = tag === '#EXT-X-STREAM-INF' ? playlists : segments;
      }
      if (tag === '#EXT-X-MAP' || tag === '#EXT-X-MEDIA') {
        const attrs = hlsAttributes(value);
        const uri = attrs.get('URI');
        if (tag === '#EXT-X-MEDIA' && (!uri || !['AUDIO', 'VIDEO'].includes(attrs.get('TYPE')))) continue;
        if (!uri?.startsWith('"') || uri.length <= 2) throw new MediaCorsError(`${label}中的初始化分片或音视频轨道缺少有效地址。`);
        addUrl(tag === '#EXT-X-MAP' ? segments : playlists, uri.slice(1, -1), playlist);
      }
    }
    if (nextUrl || (hasVariants ? hasSegments : !hasSegments)) throw new MediaCorsError(`${label}的媒体条目不完整。`);
    if (hasSegments && !ended) throw new MediaCorsError('HLS 清单仍在更新，无法为点播分片生成临时规则。');
  }
  if (!segments.size) throw new MediaCorsError('HLS 清单中没有可确认的媒体分片。');
  if (keys.has(address) || [...keys].some(key => media.has(key))) throw new MediaCorsError('HLS 媒体与密钥声明使用了同一个地址。');
  return { media, keys };
}

async function mediaProbeResult(message, sender) {
  const tabId = sender.tab?.id;
  const rule = mediaRules.get(tabId);
  if (!rule || rule.token !== message.ruleToken || rule.documentId !== sender.documentId) return {};
  const { response } = rule;
  const loadFailed = ['load', 'seek', 'timeout'].includes(message.stage);
  const canRetry = loadFailed && !response.redirectStatus && !response.otherOrigin && !response.otherCredentials;
  if (canRetry && rule.hls && !rule.hlsChecked && response.corsResponseStarted && !response.documentType && !response.invalidRange &&
      (!response.error || response.error === 'net::ERR_FAILED')) {
    rule.hlsChecked = true;
    let installStarted = false;
    try {
      const { media, keys } = await hlsResources(rule.address, (address, deadline) =>
        requestHlsPlaylistInPlayer(tabId, rule, address, deadline));
      installStarted = true;
      if (!await installHlsMediaRules(tabId, rule, media)) return {};
      rule.keys = keys;
      rule.response = {};
      return { retryWithPlaylist: true };
    } catch (error) {
      rule.hlsFailure = error instanceof MediaCorsError ? error.message : installStarted ?
        'Chrome 未能安装 HLS 精确分片规则。' : '扩展未能处理 HLS 清单。';
    }
  }
  if (canRetry && message.mode === 'anonymous' && !response.keyHttpError && response.keyPatchCandidates?.size && !rule.keyRetried) {
    rule.keyRetried = true;
    const cdnOrigin = new URL(rule.address).origin;
    const patchKeys = new Set([...response.keyPatchCandidates].filter(address => new URL(address).origin === cdnOrigin));
    if (patchKeys.size === response.keyPatchCandidates.size) {
      try {
        if (!await installHlsMediaRules(tabId, rule, patchKeys, true)) return {};
        rule.response = {};
        return { retryWithPlaylist: true };
      } catch (error) {
        rule.keyRuleFailure = error instanceof MediaCorsError ? error.message : 'Chrome 未能安装当前视频的精确密钥规则。';
      }
    } else {
      rule.keyRuleFailure = '密钥位于独立来源，请由密钥服务器允许播放器来源。';
    }
  }
  if (canRetry && message.mode === 'anonymous' && response.credentialsAllowed) {
    rule.response = {};
    return { retryWithCredentials: true };
  }
  rule.observing = false;
  return { detail: message.stage === 'ok' ? '' : mediaProbeFailure(rule, message.stage, message.mediaError) };
}

async function patchMediaCors(tabId, selected, limits, expectedSite) {
  const address = new URL(selected.patchAddress);
  const player = new URL(selected.origin);
  if (address.protocol !== 'https:' || address.username || address.password || address.hash || address.origin === player.origin ||
      (expectedSite && sitePermission(address) !== expectedSite)) throw Error('当前地址无法限定为单个跨域视频。');
  if (!await chrome.permissions.contains({ origins: [sitePermission(player), sitePermission(address)] })) return false;
  const entry = await makeMediaRule(tabId, player, address.href).catch(error => {
    if (error instanceof MediaCorsError) throw Error(`${error.message}当前继续播放原视频。`);
    throw Error('Chrome 未能建立媒体精确规则。当前继续播放原视频。');
  });
  await mediaRulesReady;
  await removeMediaRule(tabId, true);
  const token = crypto.randomUUID();
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: [entry] });
    mediaRules.set(tabId, { ids: [entry.id], token, video: selected.patchVideo, documentId: selected.documentId, frameId: selected.frameId,
      address: address.href, origin: player.origin, observing: true, response: {}, hls: /\.m3u8?$/i.test(address.pathname) });
    const started = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-patch-cors', address: address.href, ruleToken: token, limits },
      { documentId: selected.documentId });
    if (!started) throw Error('当前视频已变化，请重新检测。');
    return true;
  } catch {
    await removeMediaRule(tabId, true).catch(() => {});
    throw Error('未能为当前视频启用 CORS 补头。当前继续播放原视频。');
  }
}

async function verifyFailedEndpoint(tabId, target, origin, endpoint, port) {
  const native = nativePort;
  const probe = await nativeRequest({ action: 'permission', origin, endpoint });
  if (native !== nativePort || probe.probePort !== port || !probe.ticket || !probe.proof) return;
  const result = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-verify-loopback', port,
    ticket: probe.ticket, proof: probe.proof }, target);
  return {
    reachable: '同一端口的 HTTP 回环探测成功。',
    failed: '同一端口的 HTTP 回环探测也未成功。',
    'timed-out': '同一端口的 HTTP 回环探测超时。',
    'unexpected-response': '同一端口的 HTTP 回环探测响应未通过后台校验。',
    denied: 'Chrome 当前拒绝该播放器访问回环网络。',
    prompt: 'Chrome 当前将该播放器的回环网络权限设为「询问」。',
  }[result];
}

async function start(tabId, { documentId, origin }, replaceSessionId, stats, limits, retryFailed) {
  const target = { documentId };
  const response = await nativeRequest({
    action: 'start', owner: `${tabId}:${documentId}`, origin, replaceSessionId,
  });
  if (response.busy) return { busy: true };
  const direct = { port: response.port, ticket: response.directTicket,
    outputPort: response.outputPort, outputTicket: response.outputTicket };
  const attempts = {
    upload: { tabId, port: direct.port, path: '/frames', ticket: direct.ticket },
    output: { tabId, port: direct.outputPort, path: '/output', ticket: direct.outputTicket },
  };
  for (const attempt of Object.values(attempts)) {
    if (attempt.ticket) socketAttempts.set(attempt.ticket, attempt);
  }
  try {
    const result = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-start',
      sessionId: response.sessionId, direct, playingOnly: true, stats: stats === true, limits, retryFailed }, target);
    if (result?.error && (result.handshake === 'upload' || result.handshake === 'output')) {
      const diagnostics = await nativeRequest({ action: 'handshake-status', sessionId: response.sessionId }).catch(() => null);
      const handshake = diagnostics?.[result.handshake];
      let details = {
        'not-received': '本机后台未识别出与当前会话匹配的 WebSocket 握手。',
        'header-too-large': '本机后台收到的握手报头过长。',
        'unreadable-request': '本机后台收到本次握手请求，未能读完或解析 HTTP 报头。',
        'origin-mismatch': '本机后台拒绝了握手，网页来源与当前播放器不符。',
        'invalid-ticket': '本机后台拒绝了握手，连接票据无效。',
        expired: '本机后台拒绝了握手，连接票据已过期。',
        'invalid-upgrade': '本机后台收到的请求缺少有效的 WebSocket 升级头。',
        'out-of-order': '本机后台拒绝了握手，两条连接的建立顺序不符。',
        validated: '本机后台已通过握手校验，连接在完成前中断。',
      }[handshake];
      if (handshake === 'not-received') {
        const port = result.handshake === 'upload' ? direct.port : direct.outputPort;
        details += await verifyFailedEndpoint(tabId, target, origin, result.handshake, port).catch(() => '') || '';
      }
      const browserError = attempts[result.handshake].error;
      if (browserError) {
        details = (details ?? '') + (browserError === 'net::ERR_BLOCKED_BY_CLIENT'
          ? `Chrome 客户端拦截了此连接（${browserError}）。请检查请求拦截扩展或 DevTools 的网络请求屏蔽规则，放行 Web VFG 的本机 WebSocket 后重试。`
          : `Chrome 报告 ${browserError}。`);
      }
      if (details) {
        const status = result.error.replace('，已保留原视频。', `。${details}已保留原视频。`);
        await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-handshake-status', sessionId: response.sessionId, status }, target)
          .catch(() => {});
        throw Error(status);
      }
    }
    if (!result || result.error) throw Error(result?.error || '播放器已改变，请重试。');
    return { status: result.status };
  } catch (error) {
    await nativeRequest({ action: 'stop', sessionId: response.sessionId }).catch(() => {});
    throw error;
  } finally {
    for (const { ticket } of Object.values(attempts)) socketAttempts.delete(ticket);
  }
}

function enqueue(callback) {
  const operation = lifecycle.then(callback);
  lifecycle = operation.catch(() => {});
  return operation;
}

function newTracker(origins) {
  return { tabs: new Map(), sites: new Set(origins), loopbackRequests: new Set(), loopbackIntent: new Map(), loopbackFailures: new Map(),
    loopbackProbes: new Map(), autoMediaAttempts: new Map(), status: '正在等待可读取的视频。' };
}

async function followedSite(tracker, tab) {
  if (!tracker || !tab?.url || !/^https?:/.test(tab.url)) return;
  const url = new URL(tab.url);
  const { origin } = url;
  return tracker.sites.has(origin) && (tracker.tabs.get(tab.id) === origin ||
    await chrome.permissions.contains({ origins: [sitePermission(url)] }));
}

async function followVideo(tracker, preferredTab, requestLoopback = false, embeddedSite) {
  if (following !== tracker) return;
  clearTimeout(tracker.timer);
  let watch = false;
  try {
    const tab = preferredTab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    if (!await followedSite(tracker, tab)) return;
    watch = true;
    const tree = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    const top = tree?.find(frame => frame.frameId === 0);
    if (!top || !top.documentId || new URL(top.url).origin !== new URL(tab.url).origin) return;
    if (requestLoopback) {
      tracker.loopbackIntent.set(tab.id, { documentId: top.documentId, embeddedSite });
      tracker.loopbackFailures.delete(tab.id);
      tracker.autoMediaAttempts.delete(tab.id);
    }
    const intent = tracker.loopbackIntent.get(tab.id);
    const canAsk = intent?.documentId === top.documentId;
    if (!canAsk) tracker.loopbackIntent.delete(tab.id);
    if (canAsk && intent.embeddedSite && !await chrome.permissions.contains({ origins: [intent.embeddedSite] })) {
      tracker.status = '等待授权检测嵌入播放器。当前继续播放原视频。';
      return;
    }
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
    const candidate = await inspectTab(tab.id, limits, { playingOnly: true, retryFailed: canAsk }, tree);
    tracker.status = candidate.status || '正在等待可读取的视频。';
    const attemptedPatch = tracker.autoMediaAttempts.get(tab.id);
    const autoPatch = candidate.autoPatch && attemptedPatch?.video !== candidate.patchVideo &&
      mediaRules.get(tab.id)?.video !== candidate.patchVideo;
    if (!candidate.canStart && !candidate.corsRetry && !autoPatch) {
      if (candidate.autoPatch && attemptedPatch?.status && candidate.patchVideo === attemptedPatch.video) tracker.status = attemptedPatch.status;
      if (candidate.documentId && candidate.score > 0 && !candidate.waiting) tracker.loopbackIntent.delete(tab.id);
      else if (canAsk) tracker.status += '视频就绪后继续，等待期间播放原视频。';
      return;
    }
    if (!preferredTab && !(await chrome.tabs.query({ active: true, lastFocusedWindow: true })).some(front => front.id === tab.id)) return;
    const probe = tracker.loopbackProbes.get(tab.id);
    const loopback = await checkLoopback(tab.id, new URL(top.url).origin, candidate, probe?.port === active.port ? probe : undefined);
    if (loopback) {
      tracker.status = loopback.status;
      if (loopback.state !== 'prompt') {
        tracker.loopbackIntent.delete(tab.id);
        tracker.loopbackProbes.delete(tab.id);
      } else if (canAsk && tab.active !== false && !tracker.loopbackRequests.has(tab.id)) {
        tracker.loopbackIntent.delete(tab.id);
        askForLoopback(tracker, tab.id, top.documentId, candidate, active);
      }
      return;
    }
    tracker.loopbackIntent.delete(tab.id);
    tracker.loopbackFailures.delete(tab.id);
    if (candidate.corsRetry) {
      const result = await chrome.tabs.sendMessage(tab.id, { type: 'webvfg-frame-cors', limits, retryFailed: canAsk },
        { documentId: candidate.documentId });
      tracker.status = result?.started ? '正在检测当前地址的 CORS 兼容性。' : result?.status || '播放器已变化，正在重新检测。';
      return;
    }
    if (autoPatch) {
      try {
        const started = await patchMediaCors(tab.id, candidate, limits);
        tracker.status = started ? '正在自动为当前视频补充 CORS 响应头并试读。' :
          '需要授权访问当前视频的 CDN，当前继续播放原视频。';
        tracker.autoMediaAttempts.set(tab.id, { video: candidate.patchVideo,
          status: started ? undefined : tracker.status, waitingPermission: !started });
      } catch (error) {
        tracker.status = error.message;
        tracker.autoMediaAttempts.set(tab.id, { video: candidate.patchVideo, status: tracker.status });
      }
      return;
    }
    const result = await start(tab.id, candidate, active.sessionId, preferences.showStats, limits, canAsk);
    tracker.status = result.busy ? '本机后台正在处理另一个会话，当前继续播放原视频。' : result.status;
  } catch (error) {
    tracker.status = error.message;
  } finally {
    if (watch && following === tracker) tracker.timer = setTimeout(() => void enqueue(() => followVideo(tracker)), 1600);
  }
}

function askForLoopback(tracker, tabId, topDocumentId, { documentId, origin }, { port, permissionProbe }) {
  function record(status) {
    tracker.loopbackFailures.set(tabId, { topDocumentId, documentId, status: `${status}当前继续播放原视频。` });
  }
  if (!permissionProbe || !Number.isInteger(port) || port < 1 || port > 65535) {
    record('请将本机后台和扩展一起更新到同一版本，再重试回环授权。');
    return;
  }
  const native = nativePort;
  let background = false;
  tracker.loopbackRequests.add(tabId);
  void (async () => {
    let probe;
    try {
      probe = await nativeRequest({ action: 'permission', origin });
    } catch {
      record('本机后台未能准备回环检测，请重新加载扩展后再试。');
      return;
    }
    if (!tracker.tabs.has(tabId) || following !== tracker) return;
    if (native !== nativePort || !probe.ticket || !probe.proof) {
      record('本机后台的回环检测已失效，请重试。');
      return;
    }
    let result;
    try {
      result = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-request-loopback', port, ticket: probe.ticket, proof: probe.proof },
        { documentId });
    } catch {
      if (tracker.tabs.has(tabId) && following === tracker) record('播放器文档已变化，回环授权请求未送达，请重试。');
      return;
    }
    if (!tracker.tabs.has(tabId) || following !== tracker) return;
    if (result === 'reachable' && native === nativePort) tracker.loopbackProbes.set(tabId, { native, port, documentId });
    background = result === 'background';
    if (result === 'reachable' || result === 'granted' || result === 'background') {
      tracker.loopbackIntent.set(tabId, { documentId: topDocumentId });
    } else if (result !== 'denied') {
      const failures = {
        'timed-out': 'Chrome 回环授权请求已超时。请查看地址栏的权限提示，或打开站点设置。',
        'unexpected-response': '回环检测收到的响应与本机后台不符。请确认本机后台版本后重试。',
      };
      record(failures[result] || '未能连通本机后台，Chrome 回环权限仍为「询问」。请查看地址栏的权限提示，或打开站点设置。');
    }
  })().finally(() => {
    tracker.loopbackRequests.delete(tabId);
    if (following === tracker && !background) wakeFollow();
  });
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
      following: !!(await followedSite(following, tab)), followStatus: following?.status,
      loopbackPending: following?.loopbackRequests.has(message.tabId) };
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
    await followVideo(following, tab, message.requestLoopback === true, message.embeddedSite);
    return { loopbackPending: following.loopbackRequests.has(tab.id) };
  }
  if (message.type === 'patch-cors') {
    const tab = await chrome.tabs.get(message.tabId);
    if (!await followedSite(following, tab)) throw Error('请先尝试增强当前视频。');
    const currentRule = mediaRules.get(tab.id);
    if (currentRule && currentRule.documentId === message.documentId && currentRule.video === message.video) return {};
    const limits = frameLimits(preferences.sourceLimits);
    const selected = await inspectTab(tab.id, limits, { playingOnly: true });
    if (!selected.patchAddress || selected.documentId !== message.documentId || selected.patchVideo !== message.video) {
      throw Error('当前视频已变化，请重新检测。');
    }
    if (await checkLoopback(tab.id, new URL(tab.url).origin, selected, following.loopbackProbes.get(tab.id))) {
      throw Error('当前播放器无法访问回环网络。当前继续播放原视频。');
    }
    if (!await patchMediaCors(tab.id, selected, limits, message.mediaSite)) {
      throw Error('Chrome 未授予播放器和视频 CDN 的访问权限。当前继续播放原视频。');
    }
    following.autoMediaAttempts.set(tab.id, { video: selected.patchVideo });
    following.status = '已为当前视频补充 CORS 响应头，正在试读。';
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
    const active = await nativeRequest({ action: 'status' }).catch(() => null);
    if (active?.owner) {
      const [tabId, documentId] = active.owner.split(':');
      await chrome.tabs.sendMessage(Number(tabId), { type: 'webvfg-frame-stop' }, { documentId }).catch(() => {});
    }
    try {
      return active?.sessionId ? await nativeRequest({ action: 'stop', sessionId: active.sessionId }) : {};
    } finally {
      for (const tabId of mediaRules.keys()) await removeMediaRule(tabId, true);
    }
  }
  throw Error('不支持的操作。');
}

chrome.tabs.onRemoved.addListener(tabId => {
  following?.tabs.delete(tabId);
  following?.loopbackIntent.delete(tabId);
  following?.loopbackFailures.delete(tabId);
  following?.loopbackProbes.delete(tabId);
  following?.autoMediaAttempts.delete(tabId);
  void enqueue(() => removeMediaRule(tabId)).catch(() => {});
});
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId, documentLifecycle }) => {
  if (documentLifecycle && documentLifecycle !== 'active') return;
  void enqueue(() => {
    const rule = mediaRules.get(tabId);
    if (rule && (frameId === 0 || frameId === rule.frameId) && documentId !== rule.documentId) return removeMediaRule(tabId, true);
  }).catch(() => {});
});
chrome.tabs.onActivated.addListener(wakeFollow);
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (tab.active && change.status === 'complete') wakeFollow();
});
chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) wakeFollow();
});
chrome.runtime.onStartup.addListener(wakeFollow);
chrome.runtime.onInstalled.addListener(() => {
  // Remove the previous release's document-start registration.
  void chrome.scripting.unregisterContentScripts({ ids: ['webvfg-media-cors'] }).catch(() => {});
  wakeFollow();
});
chrome.permissions.onAdded.addListener(() => {
  for (const [tabId, attempt] of following?.autoMediaAttempts ?? []) {
    if (attempt.waitingPermission) following.autoMediaAttempts.delete(tabId);
  }
  wakeFollow();
});
chrome.permissions.onRemoved.addListener(() => {
  void enqueue(async () => {
    for (const tabId of mediaRules.keys()) await removeMediaRule(tabId, true);
  }).catch(() => {});
  wakeFollow();
});
wakeFollow();

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.type === 'webvfg-media-probe-result') {
    enqueue(() => mediaProbeResult(message, sender)).then(reply, () => reply({}));
    return true;
  }
  if (message.type === 'webvfg-release-media-rule') {
    const tabId = sender.tab?.id;
    enqueue(() => {
      const rule = mediaRules.get(tabId);
      if (rule && rule.token === message.ruleToken && rule.documentId === sender.documentId) return removeMediaRule(tabId);
    }).then(() => reply({}), () => reply({}));
    return true;
  }
  if (sender.url !== popupUrl) return;
  const operation = message.type === 'status' || message.type === 'inspect' ? handle(message) : enqueue(() => handle(message));
  operation.then(reply, error => reply({ error: error.message }));
  return true;
});
