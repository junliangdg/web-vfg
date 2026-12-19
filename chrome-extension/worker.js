importScripts('i18n.js');
const { t, sentences, LocalizedError, userMessage, hostError } = globalThis.webVfgI18n;

const hostName = 'com.webvfg.frames';
const popupUrl = chrome.runtime.getURL('popup.html');
const resolutionWidths = new Map([[720, 1280], [1080, 1920], [1440, 2560], [2160, 3840]]);
const frameRates = new Set([24, 30, 45, 60]);
const statsModes = new Set(['off', 'compact', 'detailed']);
const defaultSourceLimits = { resolution: 1440, frameRate: 45 };
const hlsPlaylistTypes = ['application', 'audio'].flatMap(group =>
  ['vnd.apple.mpegurl', 'x-mpegurl', 'mpegurl'].map(type => `${group}/${type}`));
const dnrUrlOperators = /[*^|\\]/;
const keyCorsHeaderExclusions = ['access-control-allow-origin', 'access-control-allow-credentials', 'location'];
let nativePort;
let requestId = 0;
let lifecycle = Promise.resolve();
let following;
let preparation;
const preferencesReady = chrome.storage.local.get({ enabled: false, enabledOrigins: [], gpuBoost: false, statsMode: 'off', sourceLimits: null }).then(preferences => {
  const { resolution, frameRate } = preferences.sourceLimits ?? {};
  preferences.sourceLimits = {
    resolution: resolutionWidths.has(resolution) ? resolution : defaultSourceLimits.resolution,
    frameRate: frameRates.has(frameRate) ? frameRate : defaultSourceLimits.frameRate,
  };
  preferences.gpuBoost = preferences.gpuBoost === true;
  if (!statsModes.has(preferences.statsMode)) preferences.statsMode = 'off';
  if (preferences.enabled) following = newTracker(preferences.enabledOrigins);
  return preferences;
});
const pending = new Map();
const socketAttempts = new Map();
const mediaRules = new Map();
class MediaCorsError extends LocalizedError {}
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
    if (message.errorCode || message.error) request.reject(hostError(message));
    else request.resolve(message);
  });
  port.onDisconnect.addListener(() => {
    const detail = chrome.runtime.lastError?.message;
    if (nativePort !== port) return;
    if (detail) console.warn('Web VFG native messaging disconnected:', detail);
    nativePort = undefined;
    preparation = undefined;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new LocalizedError(t('hostConnectFailed')));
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
      reject(new LocalizedError(t('hostRequestTimeout')));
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

async function inspectTab(tabId, limits,
  { playingOnly, retryFailed = false, findEmbedded = false, watchCadence = false, watchPreparation = false }, tree) {
  tree ??= await chrome.webNavigation.getAllFrames({ tabId });
  const top = tree?.find(frame => frame.frameId === 0);
  if (!top || !/^https?:/.test(top.url)) throw new LocalizedError(t('pageUnavailable'));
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
    const injected = await chrome.scripting.executeScript({ files: ['i18n.js', 'media-cors.js', 'frame-player.js'], world: 'ISOLATED',
      target: { tabId, documentIds: [documentId] } }).catch(() => null);
    if (!injected?.length) return null;
    const info = await chrome.tabs.sendMessage(tabId,
      { type: 'webvfg-frame-inspect', playingOnly, limits, retryFailed, watchCadence, watchPreparation }, target).catch(() => null);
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
  if (!selected.documentId) return { status: t('playerDocumentUnavailable') };
  return selected;
}

async function checkLoopback(tabId, topOrigin, { documentId, origin }, probe) {
  const state = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-loopback' }, { documentId }).catch(() => undefined);
  if (state === 'granted' || (state === 'prompt' && probe?.documentId === documentId && probe.native === nativePort)) return;
  let reason, settingsSite;
  if (state === 'prompt' || state === 'denied') {
    reason = state === 'prompt' ? t('loopbackPrompt', t('popupAuthorizeLoopback'), topOrigin) :
      t('loopbackDenied', topOrigin);
    if (origin !== topOrigin) reason = sentences(t('loopbackEmbeddedOrigin', origin), reason);
    settingsSite = topOrigin;
  } else if (state === 'policy-blocked') {
    reason = t('loopbackPolicyBlocked', origin);
    if (origin !== topOrigin) reason = sentences(reason, t('loopbackOpenEmbedded'));
  } else if (state === 'insecure') {
    reason = t('loopbackInsecure', origin);
  } else if (state === 'unsupported') {
    reason = t('loopbackUnsupported');
  } else {
    reason = t('loopbackDocumentChanged');
  }
  return { state, status: sentences(reason, t('videoContinues')), settingsSite };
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
  if (response.redirectStatus) return t('probeRedirect', response.redirectStatus);
  if (response.httpError) return t('probeHttpError', response.httpError);
  if (response.otherOrigin) return t('probeOtherOrigin');
  if (response.otherCredentials) return t('probeOtherCredentials');
  if (response.invalidRange) return t('probeInvalidRange');
  if (response.keyHttpError) return t('probeKeyHttpError', response.keyHttpError);
  if (response.keyMissingOrigin?.size) return sentences(t('probeKeyMissingOrigin'), keyRuleFailure);
  if (response.keyError) return t('probeKeyError', response.keyError);
  if (response.error) return t('probeChromeError', response.error);
  if (stage === 'encrypted') return t('probeEncrypted');
  if (stage === 'frame') return t('probeFrameUnreadable');
  if (hlsFailure) return hlsFailure;
  if (keys?.size && (mediaError === 4 || stage === 'timeout')) return t('probeEncryptedHls');
  if (stage === 'seek') return t('probeSeekUnreadable');
  if (stage === 'timeout') return t('probeTimedOut');
  if (mediaError === 3) return t('probeDecodeFailed');
  if (response.documentType) return t('probeNonMedia', response.documentType);
  if (hls && mediaError === 4 && response.corsResponseStarted) return t('probeHlsLoadFailed');
  if (!response.sawResponse) return t('probeNoResponse');
  if (response.corsResponseStarted && mediaError === 4) return t('probeCorsLoadFailed');
  if (mediaError === 4) return t('probeMediaLoadFailed');
  return t('probeNoFrames');
}

async function mediaRuleCondition(tabId, player, address, resourceType) {
  let filter = { urlFilter: `|${address}|` };
  // DNR interprets these characters as operators even inside an anchored URL filter.
  if (dnrUrlOperators.test(address)) {
    const regexFilter = '^' + address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
    const { isSupported } = await chrome.declarativeNetRequest.isRegexSupported({ regex: regexFilter, isCaseSensitive: true });
    if (!isSupported) throw new MediaCorsError(t('ruleMediaUrlUnsupported'));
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
    const resources = forHlsKey ? t('ruleHlsKeys') : t('ruleHlsSegments');
    throw new MediaCorsError(t('ruleHlsBudget', resources, addresses.size, remaining));
  }
  const regexCount = [...addresses].filter(address => dnrUrlOperators.test(address)).length;
  const remainingRegex = dnr.MAX_NUMBER_OF_REGEX_RULES - installed.filter(entry => entry.condition.regexFilter).length;
  if (regexCount > remainingRegex) {
    throw new MediaCorsError(t('ruleHlsRegexBudget', regexCount, remainingRegex));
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
      throw new MediaCorsError(t('hlsRetryNotSent', label));
    }
    if (result.failure === 'network') throw new MediaCorsError(t('hlsRetryNetworkFailed', label));
    if (result.status === 403) throw new MediaCorsError(t('hlsRetryDenied', label));
  }
  if (typeof result.text === 'string') return result.text;
  if (result.status) throw new MediaCorsError(t('hlsHttpError', label, result.status));
  const reasons = {
    timeout: t('hlsTimeout'), network: t('hlsNetworkError'), redirect: t('hlsRedirect'),
    empty: t('hlsEmptyBody'), range: t('hlsPartialBody'), html: t('hlsHtmlBody'),
    size: t('hlsOversizeBody'), body: t('hlsInvalidBody'),
  };
  throw new MediaCorsError(t('hlsReadError', label, reasons[result.failure] ?? t('hlsReadFailed')));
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
      throw new MediaCorsError(t('hlsUrlUnsupported'));
    }
    if (urls !== keys && resolved.origin !== cdnOrigin) {
      throw new MediaCorsError(t('hlsOtherOrigin'));
    }
    urls.add(resolved.href);
    if (urls !== keys && resolved.href !== address) {
      media.add(resolved.href);
      if (media.size > maxMediaRules) {
        throw new MediaCorsError(t('hlsRulesExceeded', maxMediaRules));
      }
    }
  }
  // Set iteration also visits variant and audio playlists discovered in the current playlist.
  for (const playlist of playlists) {
    const label = playlist === address ? t('hlsMasterPlaylist') : t('hlsChildPlaylist');
    if (keys.has(playlist)) throw new MediaCorsError(t('hlsPlaylistKeyConflict'));
    const lines = (await readHlsPlaylist(playlist, label, deadline, requestInPlayer)).split(/\r?\n/).map(line => line.trim());
    if (lines[0] !== '#EXTM3U') throw new MediaCorsError(t('hlsHeaderMissing', label));
    let nextUrl;
    let hasVariants = false;
    let hasSegments = false;
    let ended = false;
    for (const line of lines.slice(1)) {
      if (!line) continue;
      if (line[0] !== '#') {
        if (!nextUrl) throw new MediaCorsError(t('hlsUnexpectedUrl', label));
        addUrl(nextUrl, line, playlist);
        nextUrl = undefined;
        continue;
      }
      const colon = line.indexOf(':');
      const tag = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1);
      if (tag === '#EXT-X-DEFINE') throw new MediaCorsError(t('hlsVariableUrl'));
      if (tag === '#EXT-X-KEY' || tag === '#EXT-X-SESSION-KEY') {
        const attrs = hlsAttributes(value);
        const method = attrs.get('METHOD');
        const format = attrs.get('KEYFORMAT');
        const uri = attrs.get('URI');
        if (tag === '#EXT-X-KEY' && method === 'NONE' && attrs.size === 1) continue;
        if (method !== 'AES-128' || (format && format !== '"identity"') || !uri?.startsWith('"') || uri.length <= 2) {
          throw new MediaCorsError(t('hlsEncryptionUnsupported'));
        }
        addUrl(keys, uri.slice(1, -1), playlist);
      }
      if (tag === '#EXT-X-ENDLIST') ended = true;
      if (tag === '#EXT-X-STREAM-INF' || tag === '#EXTINF') {
        if (nextUrl) throw new MediaCorsError(t('hlsEntryUrlMissing', label));
        hasVariants ||= tag === '#EXT-X-STREAM-INF';
        hasSegments ||= tag === '#EXTINF';
        nextUrl = tag === '#EXT-X-STREAM-INF' ? playlists : segments;
      }
      if (tag === '#EXT-X-MAP' || tag === '#EXT-X-MEDIA') {
        const attrs = hlsAttributes(value);
        const uri = attrs.get('URI');
        if (tag === '#EXT-X-MEDIA' && (!uri || !['AUDIO', 'VIDEO'].includes(attrs.get('TYPE')))) continue;
        if (!uri?.startsWith('"') || uri.length <= 2) throw new MediaCorsError(t('hlsInvalidTrack', label));
        addUrl(tag === '#EXT-X-MAP' ? segments : playlists, uri.slice(1, -1), playlist);
      }
    }
    if (nextUrl || (hasVariants ? hasSegments : !hasSegments)) throw new MediaCorsError(t('hlsEntriesIncomplete', label));
    if (hasSegments && !ended) throw new MediaCorsError(t('hlsLiveUnsupported'));
  }
  if (!segments.size) throw new MediaCorsError(t('hlsNoSegments'));
  if (keys.has(address) || [...keys].some(key => media.has(key))) throw new MediaCorsError(t('hlsMediaKeyConflict'));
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
        t('hlsRuleInstallFailed') : t('hlsParseFailed');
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
        rule.keyRuleFailure = error instanceof MediaCorsError ? error.message : t('hlsKeyRuleInstallFailed');
      }
    } else {
      rule.keyRuleFailure = t('hlsKeyOtherOrigin');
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
      (expectedSite && sitePermission(address) !== expectedSite)) throw new LocalizedError(t('corsUrlNotScoped'));
  if (!await chrome.permissions.contains({ origins: [sitePermission(player), sitePermission(address)] })) return false;
  const entry = await makeMediaRule(tabId, player, address.href).catch(error => {
    if (error instanceof MediaCorsError) throw new LocalizedError(sentences(error.message, t('videoContinues')));
    throw new LocalizedError(t('corsRuleFailed'));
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
    if (!started) throw new LocalizedError(t('playerChangedRetry'));
    return true;
  } catch {
    await removeMediaRule(tabId, true).catch(() => {});
    throw new LocalizedError(t('corsPatchFailed'));
  }
}

async function verifyFailedEndpoint(tabId, target, origin, endpoint, port) {
  const native = nativePort;
  const probe = await nativeRequest({ action: 'permission', origin, endpoint });
  if (native !== nativePort || probe.probePort !== port || !probe.ticket || !probe.proof) return;
  const result = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-verify-loopback', port,
    ticket: probe.ticket, proof: probe.proof }, target);
  return {
    reachable: t('socketProbeReachable'),
    failed: t('socketProbeFailed'),
    'timed-out': t('socketProbeTimedOut'),
    'unexpected-response': t('socketProbeUnexpected'),
    denied: t('socketProbeDenied'),
    prompt: t('socketProbePrompt'),
  }[result];
}

function cancelPreparation() {
  if (!preparation) return;
  const { owner } = preparation;
  preparation = undefined;
  void nativeRequest({ action: 'cancel-prepare', owner }).catch(() => {});
}

async function prepareFromPopup(tabId, selection, limits, popupId) {
  const { documentId, origin, frameId, playing, canStart, loopback, width, height } = selection;
  const owner = `${tabId}:${documentId}`;
  const eligible = playing && canStart && !loopback && width > 0 && height > 0;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id !== tabId || limits !== (await preferencesReady).sourceLimits) return;
  if (eligible) {
    const frame = await chrome.webNavigation.getFrame({ tabId, documentId });
    if (frame?.documentId !== documentId || new URL(frame.url).origin !== origin ||
        (frame.documentLifecycle && frame.documentLifecycle !== 'active')) return;
    if (preparation?.owner === owner && preparation.width === width && preparation.height === height &&
        (preparation.popupId === popupId || performance.now() < preparation.expires)) return;
  } else if (preparation?.tabId !== tabId) return;
  cancelPreparation();
  if (!eligible) return;
  const queued = { owner, tabId, frameId, documentId, width, height, popupId, expires: performance.now() + 4000 };
  preparation = queued;
  void nativeRequest({ action: 'prepare', owner, origin, width, height }).catch(() => {
    if (preparation === queued) preparation = undefined;
  });
}

async function start(tabId, { documentId, origin, width, height }, replaceSessionId, { statsMode, gpuBoost }, limits, retryFailed) {
  const target = { documentId };
  const owner = `${tabId}:${documentId}`;
  const response = await nativeRequest({
    action: 'start', owner, origin, width, height, replaceSessionId, gpuBoost,
  });
  if (preparation?.owner === owner) preparation = undefined;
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
      sessionId: response.sessionId, direct, playingOnly: true, statsMode, limits, retryFailed }, target);
    const stage = result?.handshake?.stage;
    if (result?.error && (stage === 'upload' || stage === 'output')) {
      const diagnostics = await nativeRequest({ action: 'handshake-status', sessionId: response.sessionId }).catch(() => null);
      const handshake = diagnostics?.[stage];
      const hostDetail = {
        'not-received': t('handshakeNotReceived'),
        'header-too-large': t('handshakeHeaderTooLarge'),
        'unreadable-request': t('handshakeUnreadable'),
        'origin-mismatch': t('handshakeOriginMismatch'),
        'invalid-ticket': t('handshakeInvalidTicket'),
        expired: t('handshakeExpired'),
        'invalid-upgrade': t('handshakeInvalidUpgrade'),
        'out-of-order': t('handshakeOutOfOrder'),
        validated: t('handshakeValidated'),
      }[handshake];
      const probeDetail = handshake === 'not-received' ?
        await verifyFailedEndpoint(tabId, target, origin, stage, attempts[stage].port).catch(() => undefined) : undefined;
      const browserError = attempts[stage].error;
      const browserDetail = browserError && t(browserError === 'net::ERR_BLOCKED_BY_CLIENT' ? 'browserSocketBlocked' : 'probeChromeError', browserError);
      if (hostDetail || probeDetail || browserDetail) {
        const status = sentences(result.handshake.summary, hostDetail, probeDetail, browserDetail, t('videoRetained'));
        await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-handshake-status', sessionId: response.sessionId, status }, target)
          .catch(() => {});
        throw new LocalizedError(status);
      }
    }
    if (!result || result.error) throw new LocalizedError(result?.error || t('playerChangedStartRetry'));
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
    loopbackProbes: new Map(), autoMediaAttempts: new Map(), status: t('followWaiting') };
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
      tracker.status = t('followEmbeddedPermission');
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
    const candidate = await inspectTab(tab.id, limits, { playingOnly: true, retryFailed: canAsk, watchCadence: true }, tree);
    tracker.status = candidate.status || t('followWaiting');
    const attemptedPatch = tracker.autoMediaAttempts.get(tab.id);
    const autoPatch = candidate.autoPatch && attemptedPatch?.video !== candidate.patchVideo &&
      mediaRules.get(tab.id)?.video !== candidate.patchVideo;
    if (!candidate.canStart && !candidate.corsRetry && !autoPatch) {
      if (candidate.autoPatch && attemptedPatch?.status && candidate.patchVideo === attemptedPatch.video) tracker.status = attemptedPatch.status;
      if (candidate.documentId && candidate.score > 0 && !candidate.waiting) tracker.loopbackIntent.delete(tab.id);
      else if (canAsk) tracker.status = sentences(tracker.status, t('followWhenReady'));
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
      tracker.status = result?.started ? t('corsCheckingAddress') : result?.status || t('playerChangedDetecting');
      return;
    }
    if (autoPatch) {
      try {
        const started = await patchMediaCors(tab.id, candidate, limits);
        tracker.status = started ? t('corsAutoPatch') :
          t('corsNeedsCdnPermission');
        tracker.autoMediaAttempts.set(tab.id, { video: candidate.patchVideo,
          status: started ? undefined : tracker.status, waitingPermission: !started });
      } catch (error) {
        tracker.status = userMessage(error, 'corsPatchFailed');
        tracker.autoMediaAttempts.set(tab.id, { video: candidate.patchVideo, status: tracker.status });
      }
      return;
    }
    const result = await start(tab.id, candidate, active.sessionId, preferences, limits, canAsk);
    tracker.status = result.busy ? t('hostBusy') : result.status;
  } catch (error) {
    tracker.status = userMessage(error, 'playerStartFailed');
  } finally {
    if (watch && following === tracker) tracker.timer = setTimeout(() => void enqueue(() => followVideo(tracker)), 1600);
  }
}

function askForLoopback(tracker, tabId, topDocumentId, { documentId, origin }, { port, permissionProbe }) {
  function record(status) {
    tracker.loopbackFailures.set(tabId, { topDocumentId, documentId, status: sentences(status, t('videoContinues')) });
  }
  if (!permissionProbe || !Number.isInteger(port) || port < 1 || port > 65535) {
    record(t('loopbackUpdateBoth'));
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
      record(t('loopbackPrepareFailed'));
      return;
    }
    if (!tracker.tabs.has(tabId) || following !== tracker) return;
    if (native !== nativePort || !probe.ticket || !probe.proof) {
      record(t('loopbackProbeExpired'));
      return;
    }
    let result;
    try {
      result = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-request-loopback', port, ticket: probe.ticket, proof: probe.proof },
        { documentId });
    } catch {
      if (tracker.tabs.has(tabId) && following === tracker) record(t('loopbackProbeNotDelivered'));
      return;
    }
    if (!tracker.tabs.has(tabId) || following !== tracker) return;
    if (result === 'reachable' && native === nativePort) tracker.loopbackProbes.set(tabId, { native, port, documentId });
    background = result === 'background';
    if (result === 'reachable' || result === 'granted' || result === 'background') {
      tracker.loopbackIntent.set(tabId, { documentId: topDocumentId });
    } else if (result !== 'denied') {
      const failures = {
        'timed-out': t('loopbackPromptTimeout'),
        'unexpected-response': t('loopbackWrongResponse'),
      };
      record(failures[result] || t('loopbackStillPrompt'));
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
  if (message.type === 'preferences') {
    const { enabled, statsMode, sourceLimits, gpuBoost } = preferences;
    return { enabled, statsMode, sourceLimits, gpuBoost };
  }
  if (message.type === 'inspect') {
    const limits = preferences.sourceLimits;
    const watchPreparation = typeof message.popupId === 'string';
    const result = await inspectTab(message.tabId, frameLimits(limits),
      { ...message, findEmbedded: true, watchCadence: true, watchPreparation });
    if (watchPreparation) await prepareFromPopup(message.tabId, result, limits, message.popupId).catch(() => {});
    return result;
  }
  if (message.type === 'status') {
    const tab = following && await chrome.tabs.get(message.tabId).catch(() => null);
    const active = await nativeRequest({ action: 'status' }).catch(error => ({ unavailable: userMessage(error, 'hostConnectFailed') }));
    return { ...active, enabled: preferences.enabled, gpuBoost: preferences.gpuBoost, statsMode: preferences.statsMode, sourceLimits: preferences.sourceLimits,
      following: !!(await followedSite(following, tab)), followStatus: following?.status,
      loopbackPending: following?.loopbackRequests.has(message.tabId) };
  }
  if (message.type === 'source-limits') {
    const { resolution = preferences.sourceLimits.resolution, frameRate = preferences.sourceLimits.frameRate } = message;
    if (!resolutionWidths.has(resolution) || !frameRates.has(frameRate)) throw new LocalizedError(t('sourceLimitsInvalid'));
    const sourceLimits = { resolution, frameRate };
    await chrome.storage.local.set({ sourceLimits });
    preferences.sourceLimits = sourceLimits;
    cancelPreparation();
    const active = nativePort && await nativeRequest({ action: 'status' }).catch(() => null);
    if (active?.owner) {
      const [tabId, documentId] = active.owner.split(':');
      await chrome.tabs.sendMessage(Number(tabId), { type: 'webvfg-frame-limits', limits: frameLimits(sourceLimits) }, { documentId }).catch(() => {});
    }
    if (following) wakeFollow();
    return { sourceLimits };
  }
  if (message.type === 'follow') {
    const tab = message.tabId === undefined ? undefined : await chrome.tabs.get(message.tabId);
    if (tab && !/^https?:/.test(tab.url || '')) throw new LocalizedError(t('pageVideoUnavailable'));
    const origin = tab && new URL(tab.url).origin;
    const enabledOrigins = origin ? [...new Set([...preferences.enabledOrigins, origin])] : preferences.enabledOrigins;
    await chrome.storage.local.set({ enabled: true, enabledOrigins });
    preferences.enabled = true;
    preferences.enabledOrigins = enabledOrigins;
    following ??= newTracker(enabledOrigins);
    if (!tab) return {};
    following.sites.add(origin);
    following.tabs.set(tab.id, origin);
    await followVideo(following, tab, message.requestLoopback === true, message.embeddedSite);
    return { loopbackPending: following.loopbackRequests.has(tab.id) };
  }
  if (message.type === 'patch-cors') {
    const tab = await chrome.tabs.get(message.tabId);
    if (!await followedSite(following, tab)) throw new LocalizedError(t('followEnhanceFirst', t('popupAutoEnhance')));
    const currentRule = mediaRules.get(tab.id);
    if (currentRule && currentRule.documentId === message.documentId && currentRule.video === message.video) return {};
    const limits = frameLimits(preferences.sourceLimits);
    const selected = await inspectTab(tab.id, limits, { playingOnly: true });
    if (!selected.patchAddress || selected.documentId !== message.documentId || selected.patchVideo !== message.video) {
      throw new LocalizedError(t('playerChangedRetry'));
    }
    if (await checkLoopback(tab.id, new URL(tab.url).origin, selected, following.loopbackProbes.get(tab.id))) {
      throw new LocalizedError(t('loopbackUnavailable'));
    }
    if (!await patchMediaCors(tab.id, selected, limits, message.mediaSite)) {
      throw new LocalizedError(t('corsPermissionsMissing'));
    }
    following.autoMediaAttempts.set(tab.id, { video: selected.patchVideo });
    following.status = t('corsPatchTesting');
    await followVideo(following, tab);
    return {};
  }
  if (message.type === 'gpu-boost') {
    const { gpuBoost } = message;
    if (typeof gpuBoost !== 'boolean') throw new LocalizedError(t('operationUnsupported'));
    await chrome.storage.local.set({ gpuBoost });
    preferences.gpuBoost = gpuBoost;
    if (nativePort) {
      try {
        const { sessionId } = await nativeRequest({ action: 'status' });
        if (sessionId) await nativeRequest({ action: 'gpu-boost', sessionId, gpuBoost });
      } catch {
        throw new LocalizedError(t('popupGpuBoostPending'));
      }
    }
    return { gpuBoost };
  }
  if (message.type === 'stats') {
    const { mode } = message;
    if (!statsModes.has(mode)) throw new LocalizedError(t('popupStatsInvalid'));
    await chrome.storage.local.set({ statsMode: mode });
    preferences.statsMode = mode;
    const active = nativePort && await nativeRequest({ action: 'status' }).catch(() => null);
    if (active?.owner) {
      const [tabId, documentId] = active.owner.split(':');
      await chrome.tabs.sendMessage(Number(tabId), { type: 'webvfg-frame-stats', mode }, { documentId }).catch(() => {});
    }
    return { statsMode: mode };
  }
  if (message.type === 'stop') {
    await chrome.storage.local.set({ enabled: false });
    preferences.enabled = false;
    clearTimeout(following?.timer);
    following = undefined;
    cancelPreparation();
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
  throw new LocalizedError(t('operationUnsupported'));
}

chrome.tabs.onRemoved.addListener(tabId => {
  if (preparation?.tabId === tabId) cancelPreparation();
  following?.tabs.delete(tabId);
  following?.loopbackIntent.delete(tabId);
  following?.loopbackFailures.delete(tabId);
  following?.loopbackProbes.delete(tabId);
  following?.autoMediaAttempts.delete(tabId);
  void enqueue(() => removeMediaRule(tabId)).catch(() => {});
});
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId, documentLifecycle }) => {
  if (documentLifecycle && documentLifecycle !== 'active') return;
  if (preparation?.tabId === tabId && (frameId === 0 || frameId === preparation.frameId) &&
      documentId !== preparation.documentId) cancelPreparation();
  void enqueue(() => {
    const rule = mediaRules.get(tabId);
    if (rule && (frameId === 0 || frameId === rule.frameId) && documentId !== rule.documentId) return removeMediaRule(tabId, true);
  }).catch(() => {});
});
chrome.tabs.onActivated.addListener(({ tabId } = {}) => {
  if (preparation && tabId !== preparation.tabId) cancelPreparation();
  wakeFollow();
});
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (tab.active && change.status === 'complete') wakeFollow();
});
chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    if (preparation) {
      const queued = preparation;
      void chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
        if (preparation === queued && tab?.id !== queued.tabId) cancelPreparation();
      }).catch(() => {});
    }
    wakeFollow();
  }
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
  cancelPreparation();
  void enqueue(async () => {
    for (const tabId of mediaRules.keys()) await removeMediaRule(tabId, true);
  }).catch(() => {});
  wakeFollow();
});
wakeFollow();

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.type === 'webvfg-source-cadence-ready' || message.type === 'webvfg-source-preparation-invalidated') {
    if (sender.tab?.active && sender.documentId && (!sender.documentLifecycle || sender.documentLifecycle === 'active')) {
      const cadenceReady = message.type === 'webvfg-source-cadence-ready';
      if (!cadenceReady && preparation?.owner === `${sender.tab.id}:${sender.documentId}`) cancelPreparation();
      void chrome.runtime.sendMessage({ type: 'webvfg-refresh-popup', tabId: sender.tab.id }).catch(() => {});
      if (cadenceReady) wakeFollow();
    }
    return;
  }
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
  operation.then(reply, error => reply({ error: userMessage(error, 'popupActionFailed') }));
  return true;
});
