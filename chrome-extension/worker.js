importScripts('i18n.js');
const { t, sentences, hlsPermissionMessage, LocalizedError, userMessage, hostError } = globalThis.webVfgI18n;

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
const binaryKeyTypes = ['application/octet-stream', 'binary/octet-stream', 'application/binary'];
// Some CDNs map .key to Keynote. Only a full 16-byte length or range can qualify these responses.
const sizedKeyTypes = [...binaryKeyTypes, 'text/plain', 'application/vnd.apple.keynote'];
const keyRange = 'bytes 0-15/16';
const maxKeyRetries = 3;
const mediaTypePatterns = types => types.flatMap(type => [type, type + ';*', type + ' ;*', type + '\t;*']);
const downloadKeyTypes = ['application/force-download', 'application/download', 'application/x-download',
  'application/x-octet-stream', 'application/x-binary', 'application/x-iwork-keynote-sffkey'];
let nativePort;
let requestId = 0;
let lifecycle = Promise.resolve();
let following;
let preparation;
let skipPreparationPopup;
let idleCheck;
const hostIdleMs = 30000;
const preferencesReady = chrome.storage.local.get({ enabled: false, enabledOrigins: [], statsMode: 'off', sourceLimits: null }).then(preferences => {
  const { resolution, frameRate } = preferences.sourceLimits ?? {};
  preferences.sourceLimits = {
    resolution: resolutionWidths.has(resolution) ? resolution : defaultSourceLimits.resolution,
    frameRate: frameRates.has(frameRate) ? frameRate : defaultSourceLimits.frameRate,
  };
  if (!statsModes.has(preferences.statsMode)) preferences.statsMode = 'off';
  if (preferences.enabled) following = newTracker(preferences.enabledOrigins);
  return preferences;
});
const pending = new Map();
const socketAttempts = new Map();
const mediaRules = new Map();
class MediaCorsError extends LocalizedError {}
class HlsPermissionError extends MediaCorsError {
  constructor(kind, url) {
    const permission = { kind, site: sitePermission(url) };
    super(hlsPermissionMessage(permission));
    this.permission = permission;
  }
}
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
const mediaRedirectStatuses = new Set([301, 302, 303, 307, 308]);
function observedMediaRule({ tabId, documentId }) {
  const rule = mediaRules.get(tabId);
  if (rule?.observing && rule.documentId === documentId) return rule;
}

function keyResponseMatch(rawHeaders, status) {
  const headers = new Map();
  for (const { name, value } of rawHeaders) {
    const header = name.toLowerCase();
    if (headers.has(header) && ['content-length', 'content-range', 'content-type'].includes(header)) {
      return { failure: t('hlsKeyDuplicateHeader') };
    }
    headers.set(header, value);
  }
  if (headers.has('location')) return { failure: t('hlsKeyLocation') };
  if (headers.has('access-control-allow-credentials')) return { failure: t('hlsKeyCredentials') };
  const size = headers.get('content-length')?.trim();
  const range = headers.get('content-range')?.trim().toLowerCase();
  if (size !== undefined && size !== '16') return { failure: t('hlsKeyLength') };
  if ((range !== undefined && range !== keyRange) || (status === 206 && !range)) return { failure: t('hlsKeyRange') };
  const rawType = headers.get('content-type')?.split(';', 1)[0];
  const type = rawType?.trim().toLowerCase();
  if (type !== undefined && !sizedKeyTypes.includes(type)) {
    // Only interpolate a literal MIME type, never a DNR pattern from the response.
    if (!downloadKeyTypes.includes(type) && !/^application\/x-(?:[a-z0-9]{1,24}-){0,4}key$/.test(type)) {
      return { failure: t('hlsKeyType') };
    }
    if (!size && !range) return { failure: t('hlsKeyNoEvidence') };
  }
  const evidence = size ? 'length' : range ? 'range' : binaryKeyTypes.includes(type) ? 'binary' : null;
  if (!evidence) return { failure: t('hlsKeyNoEvidence') };
  // Match the observed optional whitespace without a wildcard next to the MIME subtype.
  const spacing = rawType?.match(/[ \t]{2,32}$/)?.[0];
  return { match: { type, spacing, evidence } };
}

function recordMediaRedirect(rule, details, redirectUrl, blocked = false) {
  if (details.method !== 'GET' || details.initiator !== rule.origin || !mediaRedirectStatuses.has(details.statusCode)) return;
  const { response, redirects } = rule;
  if (redirects.has(details.url)) {
    if (redirects.get(details.url) !== redirectUrl) {
      response.redirectChanged = true;
      response.redirectStatus = details.statusCode;
    }
    return;
  }
  if (rule.address !== details.url) return;
  response.redirectStatus = details.statusCode;
  const target = URL.parse(redirectUrl);
  const from = new URL(details.url);
  const foreignHop = from.origin !== rule.origin && from.origin !== target?.origin;
  if (target?.protocol !== 'https:' || target.username || target.password || target.hostname.includes('*') ||
      (foreignHop && target.origin === rule.origin) || redirects.size >= 3 ||
      redirects.has(target.href) || target.href === details.url) {
    response.redirectChanged = true;
    return;
  }
  if (response.redirectUrl && response.redirectUrl !== target.href) response.redirectChanged = true;
  response.redirectUrl = target.href;
  response.needsRoute ||= foreignHop || blocked;
}

chrome.webRequest.onBeforeRedirect.addListener(details => {
  const rule = observedMediaRule(details);
  if (!rule) return;
  // An event alone cannot establish that this response allowed credentials.
  if (rule.credentialed && rule.address === details.url) {
    if (rule.response.redirectUrl !== details.redirectUrl) {
      rule.response.redirectStatus = details.statusCode;
      rule.response.redirectChanged = true;
    }
    return;
  }
  recordMediaRedirect(rule, details, details.redirectUrl);
}, scopedMediaRequests);

function uniqueHeader(headers, name, value) {
  const matches = headers.filter(item => item.name.toLowerCase() === name);
  return matches.length === 1 && matches[0].value === value;
}

function observeRedirectHeaders(rule, details, headers) {
  const { response } = rule;
  const { responseHeaders, url, statusCode } = details;
  response.redirectStatus = statusCode;
  const location = headers.get('location');
  if (!location?.trim() || !uniqueHeader(responseHeaders, 'location', location)) {
    response.redirectChanged = true;
    return;
  }
  // Chrome can reject the redirect response before onBeforeRedirect fires.
  const foreign = new URL(url).origin !== rule.origin;
  const hasOrigin = headers.has('access-control-allow-origin');
  if (rule.credentialed) {
    if (foreign && !uniqueHeader(responseHeaders, 'access-control-allow-credentials', 'true')) {
      response.credentialsMissing = true;
      response.redirectChanged = true;
      return;
    }
    if (foreign && hasOrigin && !uniqueHeader(responseHeaders, 'access-control-allow-origin', rule.origin)) {
      response.otherOrigin = true;
      response.redirectChanged = true;
      return;
    }
  } else if (rule.failedHls || !foreign || hasOrigin || headers.has('access-control-allow-credentials')) {
    return;
  }
  const target = URL.parse(location, url);
  if (target) recordMediaRedirect(rule, details, target.href, foreign && !hasOrigin);
  else response.redirectChanged = true;
}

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
    if (statusCode >= 400 && rule.segments?.has(details.url)) response.segmentHttpError = statusCode;
    if (!rule.keys?.has(details.url)) return;
    if (statusCode >= 400) response.keyHttpError = statusCode;
    if ((statusCode === 200 || statusCode === 206) && details.method === 'GET' &&
        !responseHeaders.some(({ name }) => name.toLowerCase() === 'access-control-allow-origin')) {
      (response.keyResponsesMissingOrigin ??= new Map()).set(details.requestId,
        { url: details.url, ...keyResponseMatch(responseHeaders, statusCode) });
    }
    return;
  }
  const headers = new Map(responseHeaders.map(({ name, value }) => [name.toLowerCase(), value]));
  if (statusCode < 200 || statusCode >= 300) {
    if (statusCode >= 300 && statusCode < 400 && headers.has('location')) {
      observeRedirectHeaders(rule, details, headers);
    }
    if (statusCode >= 400) response.httpError = statusCode;
    return;
  }
  const origin = headers.get('access-control-allow-origin');
  const credentials = headers.get('access-control-allow-credentials');
  response.sawResponse = true;
  if (statusCode === 206 && !/^bytes \d+-\d+\/(?:\d+|\*)$/i.test(headers.get('content-range') ?? '')) response.invalidRange = true;
  const allowsCredentials = credentials === 'true' && (!headers.has('access-control-allow-origin') || origin === rule.origin);
  if (allowsCredentials) response.credentialsAllowed = true;
  if (rule.credentialed && new URL(details.url).origin !== rule.origin && credentials !== 'true') response.credentialsMissing = true;
  if (origin === rule.origin || origin === '*') return;
  if (headers.has('access-control-allow-origin')) response.otherOrigin = true;
  if (headers.has('access-control-allow-credentials') && !allowsCredentials) response.otherCredentials = true;
}, { ...scopedMediaRequests, types: ['media', 'xmlhttprequest'] }, ['responseHeaders', 'extraHeaders']);
chrome.webRequest.onResponseStarted.addListener(details => {
  const rule = observedMediaRule(details);
  if (rule?.address !== details.url || details.statusCode < 200 || details.statusCode >= 300) return;
  if (rule.credentialed && rule.route && (details.method !== 'GET' || details.initiator !== rule.origin ||
      !uniqueHeader(details.responseHeaders ?? [], 'access-control-allow-origin', rule.origin) ||
      !uniqueHeader(details.responseHeaders ?? [], 'access-control-allow-credentials', 'true'))) return;
  const headers = new Map(details.responseHeaders?.map(({ name, value }) => [name.toLowerCase(), value]));
  const origin = headers.get('access-control-allow-origin');
  if (origin !== rule.origin && origin !== '*' && new URL(details.url).origin !== rule.origin) return;
  rule.response.corsResponseStarted = true;
  const type = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (type === 'text/html' || type === 'application/json') rule.response.documentType = type;
  if (hlsPlaylistTypes.includes(type)) rule.hls = true;
  if (!type || type === 'text/plain' || binaryKeyTypes.includes(type)) rule.response.genericType = true;
}, scopedMediaRequests, ['responseHeaders', 'extraHeaders']);
chrome.webRequest.onErrorOccurred.addListener(details => {
  const rule = observedMediaRule(details);
  if (!rule || details.error === 'net::ERR_ABORTED' || !/^net::ERR_[A-Z0-9_]+$/.test(details.error)) return;
  if (rule.address === details.url) rule.response.error = details.error;
  if (rule.keys?.has(details.url)) {
    rule.response.keyError = details.error;
    const missing = rule.response.keyResponsesMissingOrigin?.get(details.requestId);
    if (details.error === 'net::ERR_FAILED' && missing?.url === details.url) {
      if (missing.failure) rule.response.keyHeaderFailure ??= missing.failure;
      (rule.response.keyMissingOrigin ??= new Map()).set(details.url, missing.match);
      rule.response.finishKeyWait?.();
    }
  }
}, scopedMediaRequests);

function frameLimits({ resolution, frameRate }) {
  return { longSide: resolutionWidths.get(resolution), shortSide: resolution, frameRate };
}

function releasePort(port, detail) {
  if (!port || nativePort !== port) return;
  if (detail) console.warn('Web VFG native messaging disconnected:', detail);
  clearTimeout(idleCheck);
  nativePort = preparation = undefined;
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(new LocalizedError(t('hostConnectFailed')));
  }
  pending.clear();
}

function disconnectHost() {
  const port = nativePort;
  if (!port) return;
  releasePort(port);
  port.disconnect();
}

function scheduleIdleCheck(port) {
  clearTimeout(idleCheck);
  const timer = setTimeout(() => void enqueue(async () => {
    if (nativePort !== port || idleCheck !== timer) return;
    const busy = () => pending.size || following?.loopbackRequests.size ||
      (preparation && performance.now() < preparation.expires);
    if (!busy()) {
      const status = await nativeRequest({ action: 'status' }).catch(() => null);
      if (nativePort !== port || idleCheck !== timer) return;
      if (status?.state === 'idle' && !busy()) {
        // The same open popup must not immediately warm the expired worker again.
        if (preparation) skipPreparationPopup = preparation.popupId;
        return disconnectHost();
      }
    }
    scheduleIdleCheck(port);
  }), hostIdleMs);
  idleCheck = timer;
}

function nativeStatus() {
  return nativePort ? nativeRequest({ action: 'status' }) : Promise.resolve({ state: 'idle' });
}

function connect() {
  const port = chrome.runtime.connectNative(hostName);
  scheduleIdleCheck(port);
  port.onMessage.addListener(message => {
    const request = pending.get(message.requestId);
    if (!request) return;
    pending.delete(message.requestId);
    clearTimeout(request.timer);
    if (message.state === 'running' || message.state === 'starting') scheduleIdleCheck(port);
    if (message.errorCode || message.error) request.reject(hostError(message));
    else request.resolve(message);
  });
  port.onDisconnect.addListener(() => releasePort(port, chrome.runtime.lastError?.message));
  return port;
}

function nativeRequest(message) {
  return new Promise((resolve, reject) => {
    nativePort ??= connect();
    if (message.action !== 'status') scheduleIdleCheck(nativePort);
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
      disconnectHost();
      reject(error);
    }
  });
}

const sitePermission = ({ protocol, hostname }) => `${protocol}//${hostname}/*`;

async function requireHlsSite(url, kind, sites) {
  const site = sitePermission(url);
  if (sites.has(site)) return;
  if (!await chrome.permissions.contains({ origins: [site] })) throw new HlsPermissionError(kind, url);
  sites.add(site);
}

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
    const origin = new URL(new URL(url).origin);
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
  { playingOnly, retryFailed = false, findEmbedded = false, watchCadence = false, watchPreparation = false, autoFollow = false }, tree) {
  tree ??= await chrome.webNavigation.getAllFrames({ tabId });
  const top = tree?.find(frame => frame.frameId === 0);
  if (!top || !/^https?:/.test(top.url)) throw new LocalizedError(t('pageUnavailable'));
  const origin = new URL(top.url).origin;
  const withheld = [];
  const permissions = new Map();
  const frames = await Promise.all(tree.map(async frame => {
    const { documentId, frameId, url } = frame;
    if (!documentId || !/^(?:blob:)?https?:/.test(url)) return null;
    const frameUrl = URL.parse(URL.parse(url)?.origin);
    if (!frameUrl || !/^https?:$/.test(frameUrl.protocol)) return null;
    if (frameUrl.origin !== origin) {
      const site = sitePermission(frameUrl);
      if (!permissions.has(site)) permissions.set(site, chrome.permissions.contains({ origins: [site] }));
      if (!await permissions.get(site)) {
        withheld.push(frame);
        return null;
      }
    }
    const target = { documentId };
    if (url.startsWith('blob:')) {
      // A sandboxed blob document can have an opaque origin despite the URL prefix.
      const identity = await chrome.scripting.executeScript({ world: 'ISOLATED',
        target: { tabId, documentIds: [documentId] }, func: () => globalThis.origin }).catch(() => null);
      if (identity?.[0]?.result !== frameUrl.origin) return null;
    }
    const injected = await chrome.scripting.executeScript({ files: ['i18n.js', 'media-cors.js', 'frame-player.js'], world: 'ISOLATED',
      target: { tabId, documentIds: [documentId] } }).catch(() => null);
    if (!injected?.length) return null;
    const info = await chrome.tabs.sendMessage(tabId,
      { type: 'webvfg-frame-inspect', playingOnly, limits, retryFailed, watchCadence, watchPreparation, autoFollow }, target).catch(() => null);
    return info && { ...info, origin: frameUrl.origin, documentId, frameId };
  }));
  const selected = frames.filter(Boolean).sort((first, second) => Number(!!second.canStop) - Number(!!first.canStop) ||
    Number(!!second.canStart) - Number(!!first.canStart) || Number(!!second.corsRetry) - Number(!!first.corsRetry) ||
    Number(!!second.autoPatch) - Number(!!first.autoPatch) ||
    Number(!!second.patchAddress && !second.failedHls) - Number(!!first.patchAddress && !first.failedHls) ||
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

async function checkLoopback(tabId, topOrigin, { documentId, origin, failedHls }, probe) {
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
  return { state, status: failedHls ? reason : sentences(reason, t('videoContinues')), settingsSite };
}

function activeMediaRule(tabId) {
  const rule = mediaRules.get(tabId);
  // A cancelled rule can remain in the map solely to retry deletion.
  if (rule && !rule.controller.signal.aborted) return rule;
}

async function removeMediaRule(tabId, restore = false, failure) {
  const rule = mediaRules.get(tabId);
  if (!rule) return;
  rule.observing = false;
  rule.controller.abort();
  clearTimeout(rule.liveTimer);
  try {
    if (rule.ids.length) {
      const removal = { removeRuleIds: rule.ids };
      await chrome.declarativeNetRequest.updateSessionRules(removal)
        .catch(() => chrome.declarativeNetRequest.updateSessionRules(removal));
    }
    mediaRules.delete(tabId);
  } finally {
    if (restore && !rule.restoreRequested) {
      rule.restoreRequested = true;
      await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-unpatch-cors', ruleToken: rule.token, failure },
        { documentId: rule.documentId }).catch(() => {});
    }
  }
}

function mediaProbeFailure({ response, hls, hlsFailure, keys, keyRuleFailure }, stage, mediaError) {
  if (response.httpError) return t('probeHttpError', response.httpError);
  if (response.otherOrigin) return t('probeOtherOrigin');
  if (response.credentialsMissing) return t('probeCredentialsMissing');
  if (response.otherCredentials) return t('probeOtherCredentials');
  if (response.redirectStatus) return t('probeRedirect', response.redirectStatus);
  if (response.invalidRange) return t('probeInvalidRange');
  if (response.keyHttpError) return t('probeKeyHttpError', response.keyHttpError);
  if (response.segmentHttpError) return t('probeSegmentHttpError', response.segmentHttpError);
  if (response.keyMissingOrigin?.size) return sentences(t('probeKeyMissingOrigin'), keyRuleFailure);
  if (response.keyError) return t('probeKeyError', response.keyError);
  if (hlsFailure) return hlsFailure;
  if (response.error) return t('probeChromeError', response.error);
  if (stage === 'encrypted') return t('probeEncrypted');
  if (stage === 'frame') return t('probeFrameUnreadable');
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

const regexLiteral = address => address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function mediaRuleCondition(tabId, player, address, resourceType, regex) {
  let filter = regex ? { regexFilter: regex } : { urlFilter: `|${address}|` };
  // DNR interprets these characters as operators even inside an anchored URL filter.
  if (!regex && dnrUrlOperators.test(address)) {
    const regexFilter = '^' + regexLiteral(address) + '$';
    const { isSupported } = await chrome.declarativeNetRequest.isRegexSupported({ regex: regexFilter, isCaseSensitive: true });
    if (!isSupported) throw new MediaCorsError(t('ruleMediaUrlUnsupported'));
    filter = { regexFilter };
  }
  // The request filter uses the hostname. The response allows only the exact player origin.
  return { ...filter, isUrlFilterCaseSensitive: true, tabIds: [tabId], initiatorDomains: [player.hostname],
    resourceTypes: [resourceType], requestMethods: ['get'] };
}

async function makeMediaRule(tabId, player, address, { keyMatch, regex, credentialed } = {}) {
  const condition = await mediaRuleCondition(tabId, player, address, 'media', regex);
  const excludedResponseHeaders = keyMatch ? keyCorsHeaderExclusions.map(header => ({ header })) : [
    { header: 'access-control-allow-origin' },
    { header: 'access-control-allow-credentials', excludedValues: ['true'] }, { header: 'location' },
  ];
  if (credentialed) {
    condition.responseHeaders = [{ header: 'access-control-allow-credentials', values: ['true'] }];
  } else if (keyMatch) {
    // Require the evidence observed on the failed request again on the retry.
    const knownTypes = keyMatch.evidence === 'binary' ? binaryKeyTypes : sizedKeyTypes;
    const types = mediaTypePatterns(keyMatch.type && !knownTypes.includes(keyMatch.type) ? [keyMatch.type] : knownTypes);
    if (keyMatch.spacing) types.push(keyMatch.type + keyMatch.spacing + ';*');
    const matches = {
      length: { header: 'content-length', values: ['16'] },
      range: { header: 'content-range', values: [keyRange] },
      binary: { header: 'content-type', values: types },
    };
    condition.responseHeaders = [matches[keyMatch.evidence]];
    excludedResponseHeaders.push(
      { header: 'content-length', excludedValues: ['16'] },
      { header: 'content-range', excludedValues: [keyRange] },
      { header: 'content-type', excludedValues: types });
  }
  return { id: ++nextMediaRuleId, action: { type: 'modifyHeaders', responseHeaders: [
    { header: 'access-control-allow-origin', operation: 'set', value: player.origin },
  ] }, condition: { ...condition, excludedResponseHeaders } };
}

async function groupMediaUrls(urls, budget) {
  // Factor out the shared prefix, but enumerate every suffix literally, including signatures.
  const groups = [];
  async function group(batch) {
    if (batch.length > 1 && budget > 0) {
      const first = batch[0], last = batch.at(-1);
      let prefix = 0;
      while (prefix < first.length && first[prefix] === last[prefix]) prefix++;
      const alternatives = batch.map(url => regexLiteral(url.slice(prefix))).join('|');
      const regexFilter = '^' + regexLiteral(first.slice(0, prefix)) + '(' + alternatives + ')$';
      if (regexFilter.length <= 4096 && (await chrome.declarativeNetRequest.isRegexSupported({
        regex: regexFilter, isCaseSensitive: true,
      })).isSupported) {
        groups.push({ regexFilter });
        budget--;
        return;
      }
      const middle = batch.length >> 1;
      await group(batch.slice(0, middle));
      await group(batch.slice(middle));
      return;
    }
    for (const address of batch) {
      groups.push({ address });
      if (dnrUrlOperators.test(address)) budget--;
    }
  }
  // URLs containing DNR operators need regex slots even without grouping.
  const sorted = urls.sort();
  const ordered = sorted.filter(url => dnrUrlOperators.test(url)).concat(sorted.filter(url => !dnrUrlOperators.test(url)));
  for (let i = 0; i < ordered.length; i += 32) {
    const batch = ordered.slice(i, i + 32);
    // Keep each batch sorted so first/last determine the prefix for every member.
    await group(batch.sort());
  }
  return groups;
}

async function makeHlsMediaRules(tabId, player, addresses, { replacing = [], pendingKeys = new Set(), credentialed } = {}) {
  // Segments use a Set of URLs. Keys carry the required response match for each URL.
  const keyMatches = addresses instanceof Map;
  const dnr = chrome.declarativeNetRequest;
  const removed = new Set(replacing);
  const installed = (await dnr.getSessionRules()).filter(entry => !removed.has(entry.id));
  const remaining = dnr.MAX_NUMBER_OF_SESSION_RULES - installed.length;
  const remainingRegex = dnr.MAX_NUMBER_OF_REGEX_RULES - installed.filter(entry => entry.condition.regexFilter).length;
  const urls = [...addresses.keys()];
  const group = !keyMatches && remainingRegex > 0 &&
    (urls.length + pendingKeys.size > remaining ||
      [...urls, ...pendingKeys].filter(address => dnrUrlOperators.test(address)).length > remainingRegex);
  const filters = group ? await groupMediaUrls(urls, remainingRegex) : urls.map(address => ({ address }));
  if (filters.length > remaining) {
    const resources = keyMatches ? t('ruleHlsKeys') : t('ruleHlsSegments');
    throw new MediaCorsError(t('ruleHlsBudget', resources, filters.length, remaining));
  }
  const regexCount = filters.filter(({ address, regexFilter }) => regexFilter || dnrUrlOperators.test(address)).length;
  if (regexCount > remainingRegex) {
    throw new MediaCorsError(t('ruleHlsRegexBudget', regexCount, remainingRegex));
  }
  return Promise.all(filters.map(({ address, regexFilter }) =>
    makeMediaRule(tabId, player, address, { keyMatch: keyMatches ? addresses.get(address) : undefined, regex: regexFilter, credentialed })));
}

async function currentMediaDocument(tabId, rule) {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: rule.frameId });
  return frame?.documentId === rule.documentId && (!frame.documentLifecycle || frame.documentLifecycle === 'active');
}

function installHlsRules(tabId, rule, rules, replacing = []) {
  // Only serialize mutations. A slow playlist must not block stop, navigation or permission removal.
  return enqueue(async () => {
    if (mediaRules.get(tabId) !== rule || rule.controller.signal.aborted) return false;
    if (!await currentMediaDocument(tabId, rule)) return false;
    if (!await chrome.permissions.contains({ origins: [...rule.sites] })) throw new MediaCorsError(t('corsPermissionsMissing'));
    if (rules.length || replacing.length) {
      await chrome.declarativeNetRequest.updateSessionRules({ addRules: rules, removeRuleIds: replacing });
    }
    const removed = new Set(replacing);
    rule.ids = rule.ids.filter(id => !removed.has(id));
    rule.ids.push(...rules.map(entry => entry.id));
    return true;
  });
}

// This function also runs in the player's isolated world via scripting.executeScript.
async function requestHlsPlaylist(address, deadline, cancel, useRange = true, credentials = 'omit') {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { failure: 'timeout' };
  const timeout = AbortSignal.timeout(remaining);
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
  let response;
  try {
    // Chrome's native HLS loader requests the playlist from byte zero.
    response = await fetch(address, { credentials, redirect: 'manual', cache: 'no-store', signal,
      headers: useRange ? { Range: 'bytes=0-' } : {} });
  } catch {
    return { failure: signal.aborted ? 'timeout' : 'network' };
  }
  try {
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      return { failure: 'redirect' };
    }
    if (response.status === 416 && useRange) return requestHlsPlaylist(address, deadline, cancel, false, credentials);
    if (!response.ok) return { status: response.status };
    if (!response.body) return { failure: 'empty' };
    let expectedBytes;
    if (response.status === 206) {
      const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') ?? '');
      if (!range || Number(range[1]) + 1 !== Number(range[2])) {
        return useRange ? requestHlsPlaylist(address, deadline, cancel, false, credentials) : { failure: 'range' };
      }
      if (!response.headers.has('content-encoding')) expectedBytes = Number(range[2]);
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
    if (expectedBytes !== undefined && bytes !== expectedBytes) {
      return useRange ? requestHlsPlaylist(address, deadline, cancel, false, credentials) : { failure: 'range' };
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
  condition.responseHeaders = [{ header: 'content-type', values: mediaTypePatterns(hlsPlaylistTypes) }];
  const rules = [{ id: ++nextMediaRuleId, action: { type: 'modifyHeaders', responseHeaders: [
    { header: 'access-control-allow-origin', operation: 'set', value: player.origin },
  ] }, condition: { ...condition, excludedResponseHeaders: [
    { header: 'access-control-allow-origin' }, { header: 'location' },
    { header: 'access-control-allow-credentials', ...(rule.credentialed && { excludedValues: ['true'] }) },
  ] } }, { id: ++nextMediaRuleId, action: { type: 'modifyHeaders', responseHeaders: [
    { header: 'access-control-expose-headers', operation: 'append', value: 'Content-Range' },
  ] }, condition: { ...condition, excludedResponseHeaders: [{ header: 'location' }] } }];
  const ids = rules.map(entry => entry.id);
  if (!await installHlsRules(tabId, rule, rules)) return { failure: 'network' };
  const observed = { address };
  rule.playlistRequest = observed;
  let timer;
  try {
    // A frozen document may not run its own timeout or finish the injection.
    const injected = await Promise.race([
      chrome.scripting.executeScript({ world: 'ISOLATED',
        target: { tabId, documentIds: [rule.documentId] }, func: requestHlsPlaylist,
        args: [address, deadline, null, true, rule.credentialed ? 'include' : 'omit'] }),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
      }),
    ]);
    if (!injected) return { failure: 'timeout' };
    const result = injected[0]?.result ?? { failure: 'network' };
    if (result.failure === 'network' && observed.status >= 400) return { status: observed.status };
    return result;
  } finally {
    clearTimeout(timer);
    delete rule.playlistRequest;
    await enqueue(async () => {
      if (mediaRules.get(tabId) !== rule) return;
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
      rule.ids = rule.ids.filter(id => !ids.includes(id));
    });
  }
}

async function readHlsPlaylist(address, label, deadline, requestInPlayer, signal) {
  const attemptDeadline = () => Math.min(deadline, Date.now() + 5000);
  let result = await requestHlsPlaylist(address, attemptDeadline(), signal);
  signal?.throwIfAborted();
  if (requestInPlayer && Date.now() < deadline &&
      (result.status === 401 || result.status === 403 || result.failure === 'network' || result.failure === 'timeout')) {
    try {
      result = await requestInPlayer(address, attemptDeadline());
    } catch {
      throw new MediaCorsError(t('hlsRetryNotSent', label));
    }
    if (result.failure === 'network') throw new MediaCorsError(t('hlsRetryNetworkFailed', label));
    if (result.failure === 'timeout') throw new MediaCorsError(t('hlsRetryTimeout', label));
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

function hlsVariables(parent) {
  const values = new Map();
  const encoder = new TextEncoder();
  let remaining = 512 * 1024;
  function invalid() { throw new MediaCorsError(t('hlsVariableUrl')); }
  function define(value) {
    const imported = /^IMPORT="([A-Za-z0-9_-]+)"$/.exec(value);
    const forward = /^NAME="([A-Za-z0-9_-]+)",VALUE="([^"]*)"$/.exec(value);
    const reverse = /^VALUE="([^"]*)",NAME="([A-Za-z0-9_-]+)"$/.exec(value);
    const name = imported?.[1] ?? forward?.[1] ?? reverse?.[2];
    if (!name || values.has(name)) invalid();
    if (imported) {
      if (!parent?.has(name)) invalid();
      values.set(name, parent.get(name));
      return;
    }
    const literal = forward?.[2] ?? reverse[1];
    if (literal.includes('{$')) invalid();
    values.set(name, { literal, bytes: encoder.encode(literal).length });
  }
  function expand(raw) {
    if (!raw.includes('{$')) return raw;
    return raw.replace(/\{\$([A-Za-z0-9_-]+)\}/g, (_, name) => {
      const value = values.get(name);
      if (!value || value.bytes > remaining) invalid();
      remaining -= value.bytes;
      return value.literal;
    });
  }
  return { values, define, expand };
}

const networkAddress = url => url.split('#', 1)[0];

async function hlsResources(address, requestInPlayer, signal, sites = new Set([sitePermission(new URL(address))]), detectEntry = false) {
  const cdnOrigin = new URL(address).origin;
  const playlists = new Set([address]);
  const parents = new Map();
  const segments = new Set();
  const keys = new Set();
  const keyResources = new Set();
  const media = new Set();
  const maxResources = 20000;
  let addressBudget = 8 * 1024 * 1024;
  let refreshMs;
  const deadline = Date.now() + 15000;
  function addUrl(urls, raw, base, variables) {
    raw = variables.expand(raw);
    const resolved = URL.parse(raw, base);
    if (!raw || resolved?.protocol !== 'https:' || resolved.hostname.includes('*') || resolved.username || resolved.password ||
        raw.includes('{$')) {
      throw new MediaCorsError(t('hlsUrlUnsupported'));
    }
    if (!urls.has(resolved.href)) {
      addressBudget -= resolved.href.length;
      if (addressBudget < 0 || playlists.size + segments.size + keys.size >= maxResources) {
        throw new MediaCorsError(t('hlsRulesExceeded', maxResources));
      }
    }
    if (urls === keys) keyResources.add(networkAddress(resolved.href));
    if (urls === playlists) {
      const previous = parents.get(resolved.href);
      // An import from two different parent playlists would be ambiguous.
      if (previous !== undefined && previous !== variables.values && (previous.size || variables.values.size)) {
        throw new MediaCorsError(t('hlsVariableUrl'));
      }
      parents.set(resolved.href, variables.values);
    }
    urls.add(resolved.href);
    if (urls !== keys && resolved.href !== address &&
        (urls === playlists || resolved.origin === cdnOrigin || resolved.origin === new URL(base).origin)) {
      media.add(resolved.href);
    }
  }
  // Set iteration also visits variant and audio playlists discovered in the current playlist.
  for (const playlist of playlists) {
    const label = playlist === address ? t('hlsMasterPlaylist') : t('hlsChildPlaylist');
    if (keyResources.has(networkAddress(playlist))) throw new MediaCorsError(t('hlsPlaylistKeyConflict'));
    if (playlist !== address) await requireHlsSite(new URL(playlist), 'playlist', sites);
    signal?.throwIfAborted();
    const detecting = detectEntry && playlist === address;
    const body = await readHlsPlaylist(playlist, label, deadline, requestInPlayer, signal)
      .catch(error => {
        if (detecting && error instanceof MediaCorsError) return '';
        throw error;
      });
    const lines = body.split(/\r?\n/).map(line => line.trim());
    if (detecting && lines[0] !== '#EXTM3U') return null;
    if (lines[0] !== '#EXTM3U') throw new MediaCorsError(t('hlsHeaderMissing', label));
    const variables = hlsVariables(parents.get(playlist));
    let nextUrl;
    let hasVariants = false;
    let hasSegments = false;
    let ended = false;
    let targetDuration;
    for (const line of lines.slice(1)) {
      if (!line) continue;
      if (line[0] !== '#') {
        if (!nextUrl) throw new MediaCorsError(t('hlsUnexpectedUrl', label));
        addUrl(nextUrl, line, playlist, variables);
        nextUrl = undefined;
        continue;
      }
      const colon = line.indexOf(':');
      const tag = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1);
      if (tag === '#EXT-X-DEFINE') variables.define(value);
      if (tag === '#EXT-X-KEY' || tag === '#EXT-X-SESSION-KEY') {
        const attrs = hlsAttributes(value);
        const method = attrs.get('METHOD');
        const format = attrs.get('KEYFORMAT');
        const uri = attrs.get('URI');
        if (tag === '#EXT-X-KEY' && method === 'NONE' && attrs.size === 1) continue;
        if (method !== 'AES-128' || (format && format !== '"identity"') || !uri?.startsWith('"') || uri.length <= 2) {
          throw new MediaCorsError(t('hlsEncryptionUnsupported'));
        }
        addUrl(keys, uri.slice(1, -1), playlist, variables);
      }
      if (tag === '#EXT-X-ENDLIST') ended = true;
      if (tag === '#EXT-X-TARGETDURATION' && /^\d+$/.test(value)) targetDuration = Number(value);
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
        addUrl(tag === '#EXT-X-MAP' ? segments : playlists, uri.slice(1, -1), playlist, variables);
      }
    }
    if (nextUrl || (hasVariants ? hasSegments : !hasSegments)) throw new MediaCorsError(t('hlsEntriesIncomplete', label));
    if (hasSegments && !ended) {
      if (!Number.isSafeInteger(targetDuration) || targetDuration <= 0) throw new MediaCorsError(t('hlsLiveUnsupported'));
      refreshMs = Math.min(refreshMs ?? 10000, Math.max(1000, targetDuration * 500));
    }
  }
  if (!segments.size) throw new MediaCorsError(t('hlsNoSegments'));
  // Chrome matches the full media URL, but fragments cannot distinguish two resources on the server.
  if (keys.size && [...playlists, ...segments].some(url => keyResources.has(networkAddress(url)))) {
    throw new MediaCorsError(t('hlsMediaKeyConflict'));
  }
  // Check each additional host once. Chrome may already be able to play its segments without our intervention.
  const withheld = new Map();
  for (const segment of segments) {
    if (media.has(segment) || segment === address) continue;
    const url = new URL(segment);
    const site = sitePermission(url);
    if (withheld.has(site)) continue;
    if (!sites.has(site)) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw new MediaCorsError(t('hlsReadError', t('hlsMasterPlaylist'), t('hlsTimeout')));
      if (!await chrome.permissions.contains({ origins: [site] })) {
        withheld.set(site, url);
        continue;
      }
      sites.add(site);
    }
    media.add(segment);
  }
  return { media, keys, segments, refreshMs, withheldSegment: withheld.values().next().value };
}

async function readRulePlaylists(tabId, rule, detectEntry = false) {
  const { signal } = rule.controller;
  const resources = await hlsResources(rule.address, (address, deadline) =>
    requestHlsPlaylistInPlayer(tabId, rule, address, deadline), signal, rule.sites, detectEntry);
  signal.throwIfAborted();
  if (resources) {
    const redirected = new Set([...rule.redirects.keys()].map(networkAddress));
    if ([...resources.keys].some(url => redirected.has(networkAddress(url)))) {
      throw new MediaCorsError(t('hlsMediaKeyConflict'));
    }
    for (const address of resources.media) {
      if (new URL(address).origin === rule.origin) resources.media.delete(address);
    }
  }
  return resources;
}

function sameAddresses(left, right) {
  return left.size === right.size && [...left].every(url => right.has(url));
}

function mediaKeyOverlap(media, keys) {
  if (!keys.size) return false;
  const resources = new Set([...keys].map(networkAddress));
  return [...media].some(url => resources.has(networkAddress(url)));
}

function scheduleLiveRefresh(tabId, rule, due) {
  if (!rule.live || rule.controller.signal.aborted) return;
  rule.liveTimer = setTimeout(async () => {
    try {
      if (mediaRules.get(tabId) !== rule || rule.controller.signal.aborted) return;
      if (!await currentMediaDocument(tabId, rule)) throw new MediaCorsError(t('playerDocumentUnavailable'));
      if (!await chrome.permissions.contains({ origins: [...rule.sites] })) throw new MediaCorsError(t('corsPermissionsMissing'));
      const next = await readRulePlaylists(tabId, rule);
      const previous = rule.live;
      // Only Chrome may load new keys. Never carry a media rule across a change of resource role.
      if (!sameAddresses(next.keys, rule.keys)) {
        if (rule.patchedKeys?.size || mediaKeyOverlap(previous.installed, next.keys) || mediaKeyOverlap(next.media, rule.keys)) {
          throw new MediaCorsError(t('hlsLiveUnsupported'));
        }
        rule.keys = next.keys;
      }
      if (!sameAddresses(next.media, previous.media)) {
        const media = new Set([...previous.media, ...next.media]);
        const rules = await makeHlsMediaRules(tabId, new URL(rule.origin), media, { replacing: previous.ids, credentialed: rule.credentialed });
        if (!await installHlsRules(tabId, rule, rules, previous.ids)) throw new MediaCorsError(t('playerDocumentUnavailable'));
        if (next.refreshMs) {
          rule.live = { media: next.media, installed: media, ids: rules.map(entry => entry.id), expected: due + 2 * next.refreshMs };
        }
      }
      if (!next.refreshMs) {
        delete rule.live;
        return;
      }
      // A playlist update can land between a poll and the player's next native request.
      // Check just ahead of the last observed publication phase, then again if it was too early.
      const { expected = 0 } = rule.live;
      const early = expected - Math.min(250, next.refreshMs / 4);
      let nextDue = due + next.refreshMs;
      if (early > due) nextDue = Math.min(nextDue, early);
      else if (expected > due) nextDue = Math.min(nextDue, expected);
      // Keep the lead over the native reload instead of accumulating fetch and timer delays.
      scheduleLiveRefresh(tabId, rule, Math.max(Date.now() + 200, nextDue));
    } catch {
      await enqueue(() => {
        if (mediaRules.get(tabId) === rule) return removeMediaRule(tabId, true, t('hlsLiveUnsupported'));
      }).catch(() => {});
    }
  }, Math.max(0, due - Date.now()));
}

// The video element can report a load error before webRequest delivers ERR_FAILED.
function waitForKeyFailure(response, signal) {
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      delete response.finishKeyWait;
      resolve();
    }
    const timer = setTimeout(finish, 150);
    response.finishKeyWait = finish;
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function mediaProbeResult(message, sender) {
  const tabId = sender.tab?.id;
  const rule = mediaRules.get(tabId);
  if (!rule?.observing || rule.probing || rule.token !== message.ruleToken || rule.documentId !== sender.documentId) return {};
  rule.probing = true;
  try {
    const result = await finishMediaProbe(tabId, rule, message);
    // Stagger the first refresh so the next one starts shortly before Chrome's target duration.
    if (result.confirmed && rule.live) scheduleLiveRefresh(tabId, rule, Date.now() + rule.live.refreshMs - 80);
    return rule.controller.signal.aborted ? {} : result;
  } catch (error) {
    if (rule.controller.signal.aborted) return {};
    if (!(error instanceof HlsPermissionError)) throw error;
    rule.observing = false;
    return { detail: error.message, hlsPermission: error.permission };
  } finally {
    rule.probing = false;
  }
}

async function finishMediaProbe(tabId, rule, message) {
  const { response } = rule;
  const initialMode = rule.credentialed ? 'use-credentials' : 'anonymous';
  if ((rule.credentialed || rule.route || rule.failedHls) && message.mode !== initialMode) {
    rule.observing = false;
    return { detail: t('corsModeChanged') };
  }
  if (message.stage === 'ok') {
    rule.observing = false;
    if (response.redirectChanged || (rule.route && !response.corsResponseStarted) ||
        ((rule.failedHls || rule.route) && (response.redirectStatus || response.httpError || response.documentType ||
        response.otherOrigin || response.otherCredentials || response.credentialsMissing || response.invalidRange))) {
      return { detail: mediaProbeFailure(rule, 'load', message.mediaError) };
    }
    if (!await currentMediaDocument(tabId, rule)) return { detail: t('playerDocumentUnavailable') };
    const confirmed = await chrome.permissions.contains({ origins: [...rule.sites] });
    return { confirmed, detail: confirmed ? '' : t('corsPermissionsMissing') };
  }
  const loadFailed = ['load', 'seek', 'timeout'].includes(message.stage);
  if (loadFailed && message.mode === initialMode && response.redirectUrl && !response.redirectChanged &&
      !rule.hlsChecked && !response.httpError && !response.otherOrigin && !response.otherCredentials) {
    const target = new URL(response.redirectUrl);
    await requireHlsSite(target, rule.credentialed ? 'credentialedRedirect' : 'redirect', rule.sites);
    try {
      const player = new URL(rule.origin);
      const rules = target.origin === rule.origin ? [] : [await makeMediaRule(tabId, player, target.href, { credentialed: rule.credentialed })];
      let route;
      if (response.needsRoute) {
        // Give the media element a fresh, same-origin starting point. A direct
        // foreign-to-foreign redirect would send Origin: null. Keep the destination out of the DOM.
        const url = new URL('/.well-known/web-vfg/' + crypto.randomUUID(), player);
        const condition = await mediaRuleCondition(tabId, player, url.href, 'media');
        route = { id: ++nextMediaRuleId, path: url.pathname };
        rules.push({ id: route.id, condition, action: { type: 'redirect', redirect: { url: target.href } } });
      }
      const replacing = route && rule.route ? [rule.route.id] : [];
      if (!await installHlsRules(tabId, rule, rules, replacing)) return {};
      if (route) rule.route = route;
      rule.redirects.set(rule.address, target.href);
      rule.address = target.href;
      rule.hls ||= /\.m3u8?$/i.test(target.pathname);
      rule.response = {};
      return { retryWithPlaylist: true, route: rule.route?.path };
    } catch {
      return { detail: t('corsRuleFailed') };
    }
  }
  if (loadFailed && message.mode === 'anonymous' && response.keyResponsesMissingOrigin?.size &&
      !response.keyError && !response.keyHttpError && !response.httpError && !response.segmentHttpError) {
    await waitForKeyFailure(response, rule.controller.signal);
    if (rule.controller.signal.aborted) return {};
  }
  const canRetry = loadFailed && !response.redirectStatus && !response.otherOrigin && !response.otherCredentials &&
    !response.credentialsMissing;
  const detectEntry = !rule.hls && response.genericType && message.mode === initialMode && message.mediaError === 4;
  const readableEntry = response.corsResponseStarted && !response.documentType && !response.invalidRange &&
    (!rule.credentialed || new URL(rule.address).origin === rule.origin || response.credentialsAllowed);
  if (canRetry && (rule.hls || detectEntry) && !rule.hlsChecked && readableEntry &&
      (!response.error || response.error === 'net::ERR_FAILED')) {
    rule.hlsChecked = true;
    let installStarted = false;
    try {
      const resources = await readRulePlaylists(tabId, rule, detectEntry);
      if (resources) {
        rule.hls = true;
        const { media, keys, segments, refreshMs, withheldSegment } = resources;
        installStarted = true;
        const rules = await makeHlsMediaRules(tabId, new URL(rule.origin), media, { pendingKeys: keys, credentialed: rule.credentialed });
        if (!await installHlsRules(tabId, rule, rules)) return {};
        if (refreshMs) rule.live = { media, installed: media, refreshMs, ids: rules.map(entry => entry.id) };
        rule.keys = keys;
        rule.segments = segments;
        rule.withheldSegment = withheldSegment;
        rule.response = {};
        return { retryWithPlaylist: true };
      }
    } catch (error) {
      if (error instanceof HlsPermissionError) throw error;
      rule.hlsFailure = error instanceof MediaCorsError ? error.message : installStarted ?
        t('hlsRuleInstallFailed') : t('hlsParseFailed');
    }
  }
  const checkKeys = canRetry && message.mode === 'anonymous' && !response.keyHttpError && !response.httpError && !response.segmentHttpError;
  if (checkKeys && response.keyMissingOrigin?.size) {
    const matches = new Map(response.keyMissingOrigin);
    const keys = [...matches.keys()];
    rule.patchedKeys ??= new Set();
    if (response.keyHeaderFailure) {
      rule.keyRuleFailure = response.keyHeaderFailure;
    } else if (keys.some(address => rule.patchedKeys.has(address)) || rule.keyRetries >= maxKeyRetries) {
      rule.keyRuleFailure = t('hlsKeyRetryFailed');
    } else {
      for (const address of keys) await requireHlsSite(new URL(address), 'key', rule.sites);
      try {
        const rules = await makeHlsMediaRules(tabId, new URL(rule.origin), matches);
        if (!await installHlsRules(tabId, rule, rules)) return {};
        for (const address of keys) rule.patchedKeys.add(address);
        rule.keyRetries++;
        rule.response = {};
        return { retryWithPlaylist: true };
      } catch (error) {
        rule.keyRuleFailure = error instanceof MediaCorsError ? error.message : t('hlsKeyRuleInstallFailed');
      }
    }
  } else if (checkKeys && rule.keys?.size && !response.keyError) {
    // Chrome can hide webRequest events for keys on hosts without access. Try native CORS first.
    for (const address of rule.keys) await requireHlsSite(new URL(address), 'key', rule.sites);
  }
  if ((checkKeys || (rule.credentialed && canRetry && !response.httpError && !response.segmentHttpError && !response.keyHttpError)) &&
      rule.withheldSegment && !response.keyError && !response.keyMissingOrigin?.size) {
    throw new HlsPermissionError('segment', rule.withheldSegment);
  }
  if (!rule.route && !rule.failedHls && canRetry && message.mode === 'anonymous' && response.credentialsAllowed && !response.keyMissingOrigin?.size &&
      !response.keyHttpError && !response.segmentHttpError && !rule.patchedKeys?.size) {
    rule.response = {};
    return { retryWithCredentials: true };
  }
  rule.observing = false;
  return { detail: mediaProbeFailure(rule, message.stage, message.mediaError) };
}

async function patchMediaCors(tabId, selected, limits, expectedSite) {
  const address = new URL(selected.patchAddress);
  const player = new URL(selected.origin);
  const hls = /\.m3u8?$/i.test(address.pathname);
  const credentialed = selected.patchMode === 'use-credentials';
  const declaredMedia = (credentialed || selected.patchMode === 'anonymous') && /\.(?:mp4|m4v|webm|mov|ogv)$/i.test(address.pathname);
  if (address.protocol !== 'https:' || address.hostname.includes('*') || address.username || address.password ||
      (selected.failedHls && !hls && !declaredMedia) ||
      (expectedSite && sitePermission(address) !== expectedSite)) throw new LocalizedError(t('corsUrlNotScoped'));
  const sites = new Set([sitePermission(player), sitePermission(address)]);
  if (!await chrome.permissions.contains({ origins: [...sites] })) return false;
  const entry = address.origin === player.origin ? null : await makeMediaRule(tabId, player, address.href, { credentialed }).catch(error => {
    if (error instanceof MediaCorsError) throw new LocalizedError(sentences(error.message,
      t(selected.failedHls ? 'hlsStillUnavailable' : 'videoContinues')));
    throw new LocalizedError(t('corsRuleFailed'));
  });
  try {
    await mediaRulesReady;
    await removeMediaRule(tabId, true);
  } catch {
    throw new LocalizedError(t('corsRuleCleanupFailed'));
  }
  try {
    if (entry) await chrome.declarativeNetRequest.updateSessionRules({ addRules: [entry] });
  } catch {
    throw new LocalizedError(t('corsRuleFailed'));
  }
  const token = crypto.randomUUID();
  mediaRules.set(tabId, { ids: entry ? [entry.id] : [], redirects: new Map(), token, video: selected.patchVideo, documentId: selected.documentId, frameId: selected.frameId,
    address: address.href, origin: player.origin, sites, controller: new AbortController(), keyRetries: 0,
    observing: true, response: {}, hls, credentialed, failedHls: selected.failedHls });
  const result = await chrome.tabs.sendMessage(tabId, { type: 'webvfg-frame-patch-cors', address: address.href,
    patchVideo: selected.patchVideo, ruleToken: token, limits }, { documentId: selected.documentId }).catch(() => undefined);
  if (result === true) return true;
  await removeMediaRule(tabId, true);
  if (result?.waiting && !selected.failedHls) return result;
  throw new LocalizedError(t(result === false ? 'playerChangedRetry' : 'playerDocumentUnavailable'));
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
  if (popupId === skipPreparationPopup) return;
  cancelPreparation();
  if (!eligible) return;
  const queued = { owner, tabId, frameId, documentId, width, height, popupId, expires: performance.now() + 4000 };
  preparation = queued;
  void nativeRequest({ action: 'prepare', owner, origin, width, height }).catch(() => {
    if (preparation === queued) preparation = undefined;
  });
}

async function start(tabId, { documentId, origin, width, height }, replaceSessionId, { statsMode }, limits, retryFailed) {
  const target = { documentId };
  const owner = `${tabId}:${documentId}`;
  const response = await nativeRequest({
    action: 'start', owner, origin, width, height, replaceSessionId,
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

function recordPatchAttempt(tracker, tabId, candidate, result, retry = false) {
  const attempt = { video: candidate.patchVideo, hlsSite: candidate.hlsPermission?.site };
  if (result?.waiting) {
    // Keep no rules while waiting. Recheck playback, host permissions and the selected video on the next scan.
    if (!retry) attempt.resume = { documentId: candidate.documentId, until: Date.now() + 15000 };
    attempt.status = t('playerChangedRetry');
    tracker.status = result.status;
  } else if (!result) {
    attempt.waitingPermission = true;
    tracker.status = attempt.status = t('corsNeedsCdnPermission');
  } else {
    tracker.status = t('corsPatchTesting');
  }
  tracker.autoMediaAttempts.set(tabId, attempt);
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
    const active = await nativeStatus();
    if (active.state === 'stopping') return;
    const current = tree.find(frame => active.owner === `${tab.id}:${frame.documentId}`);
    if (current) {
      if (active.state === 'starting') return;
      const usable = await chrome.tabs.sendMessage(tab.id, { type: 'webvfg-frame-following' }, { documentId: current.documentId }).catch(() => false);
      if (usable) return;
    }
    const candidate = await inspectTab(tab.id, limits, { playingOnly: true, retryFailed: canAsk, watchCadence: true, autoFollow: true }, tree);
    tracker.status = candidate.status || t('followWaiting');
    const attemptedPatch = tracker.autoMediaAttempts.get(tab.id);
    // A Chrome permission prompt can close the popup before it sends patch-cors.
    const hlsSite = candidate.hlsPermission?.site;
    const retryGranted = hlsSite && (attemptedPatch?.video !== candidate.patchVideo || attemptedPatch?.hlsSite !== hlsSite) &&
      await chrome.permissions.contains({ origins: [hlsSite] });
    const resume = attemptedPatch?.resume;
    const retryReady = resume && resume.until >= Date.now() && resume.documentId === candidate.documentId &&
      candidate.patchVideo === attemptedPatch.video && hlsSite === attemptedPatch.hlsSite &&
      (!hlsSite || await chrome.permissions.contains({ origins: [hlsSite] }));
    const autoPatch = (retryReady || retryGranted || (candidate.autoPatch && attemptedPatch?.video !== candidate.patchVideo)) &&
      activeMediaRule(tab.id)?.video !== candidate.patchVideo;
    if (!candidate.canStart && !candidate.corsRetry && !autoPatch && !(candidate.failedHls && canAsk)) {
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
        const host = active.port ? active : await nativeRequest({ action: 'status' });
        askForLoopback(tracker, tab.id, top.documentId, candidate, host);
      }
      return;
    }
    tracker.loopbackIntent.delete(tab.id);
    tracker.loopbackFailures.delete(tab.id);
    // Loopback consent alone is not a request to play a failed HLS source.
    if (candidate.failedHls && !autoPatch) return;
    if (candidate.corsRetry) {
      const result = await chrome.tabs.sendMessage(tab.id, { type: 'webvfg-frame-cors', limits, retryFailed: canAsk },
        { documentId: candidate.documentId });
      tracker.status = result?.started ? t('corsCheckingAddress') : result?.status || t('playerChangedDetecting');
      return;
    }
    if (autoPatch) {
      try {
        const result = await patchMediaCors(tab.id, candidate, limits);
        recordPatchAttempt(tracker, tab.id, candidate, result, retryReady);
        if (result === true) tracker.status = t('corsAutoPatch');
      } catch (error) {
        tracker.status = userMessage(error, 'corsPatchFailed');
        tracker.autoMediaAttempts.set(tab.id, { video: candidate.patchVideo, hlsSite, status: tracker.status });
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

function askForLoopback(tracker, tabId, topDocumentId, { documentId, origin, failedHls }, { port, permissionProbe }) {
  function record(status) {
    tracker.loopbackFailures.set(tabId, { topDocumentId, documentId, status: failedHls ? status : sentences(status, t('videoContinues')) });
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
    const { enabled, statsMode, sourceLimits } = preferences;
    return { enabled, statsMode, sourceLimits };
  }
  if (message.type === 'inspect') {
    const limits = preferences.sourceLimits;
    const watchPreparation = typeof message.popupId === 'string' && message.popupId !== skipPreparationPopup;
    const result = await inspectTab(message.tabId, frameLimits(limits),
      { ...message, findEmbedded: true, watchCadence: true, watchPreparation });
    if (watchPreparation) await prepareFromPopup(message.tabId, result, limits, message.popupId).catch(() => {});
    return result;
  }
  if (message.type === 'status') {
    const tab = following && await chrome.tabs.get(message.tabId).catch(() => null);
    const active = await nativeStatus().catch(error => ({ unavailable: userMessage(error, 'hostConnectFailed') }));
    return { ...active, enabled: preferences.enabled, statsMode: preferences.statsMode, sourceLimits: preferences.sourceLimits,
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
    const currentRule = activeMediaRule(tab.id);
    if (currentRule && currentRule.documentId === message.documentId && currentRule.video === message.video) return {};
    const limits = frameLimits(preferences.sourceLimits);
    const selected = await inspectTab(tab.id, limits, { playingOnly: true });
    if (!selected.patchAddress || selected.documentId !== message.documentId || selected.patchVideo !== message.video ||
        selected.hlsPermission?.site !== message.hlsSite) {
      throw new LocalizedError(t('playerChangedRetry'));
    }
    if (message.hlsSite && !await chrome.permissions.contains({ origins: [message.hlsSite] })) {
      throw new LocalizedError(t('corsPermissionsMissing'));
    }
    if (await checkLoopback(tab.id, new URL(tab.url).origin, selected, following.loopbackProbes.get(tab.id))) {
      throw new LocalizedError(t('loopbackUnavailable'));
    }
    const result = await patchMediaCors(tab.id, selected, limits, message.mediaSite);
    if (!result) throw new LocalizedError(t('corsPermissionsMissing'));
    recordPatchAttempt(following, tab.id, selected, result);
    await followVideo(following, tab);
    return {};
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
    skipPreparationPopup = message.popupId;
    cancelPreparation();
    const active = await nativeStatus().catch(() => null);
    if (active?.owner) {
      const [tabId, documentId] = active.owner.split(':');
      await chrome.tabs.sendMessage(Number(tabId), { type: 'webvfg-frame-stop' }, { documentId }).catch(() => {});
    }
    try {
      return active?.sessionId ? await nativeRequest({ action: 'stop', sessionId: active.sessionId }) : {};
    } finally {
      disconnectHost();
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
    for (const attempt of following?.autoMediaAttempts.values() ?? []) delete attempt.resume;
    for (const tabId of mediaRules.keys()) await removeMediaRule(tabId, true);
  }).catch(() => {});
  wakeFollow();
});
wakeFollow();

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.type === 'webvfg-source-resumed') {
    if (sender.tab?.active && sender.documentId && (!sender.documentLifecycle || sender.documentLifecycle === 'active')) wakeFollow();
    return;
  }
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
    mediaProbeResult(message, sender).then(reply, () => reply({}));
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
