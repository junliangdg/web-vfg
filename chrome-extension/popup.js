const { t, LocalizedError, userMessage } = globalThis.webVfgI18n;
document.documentElement.lang = t('languageTag');
for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);

const startButton = document.querySelector('#start');
const restoreButton = document.querySelector('#restore');
const statusText = document.querySelector('#status');
const loopbackSettings = document.querySelector('#loopback-settings');
const stats = document.querySelector('#stats');
const boost = document.querySelector('#gpu-boost');
const enabledState = document.querySelector('#enabled-state');
const limitsFieldset = document.querySelector('#source-limits');
const limitSelects = limitsFieldset.querySelectorAll('select');
let tab;
let selection;
let active;
let enabled = false;
let sourceLimits;
let statsMode;
let gpuBoost;
let busy = false;
let refreshId = 0;
let actionError;
const popupId = crypto.randomUUID();

async function request(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (!result || result.error) throw new LocalizedError(result?.error || t('popupWorkerUnavailable'));
  return result;
}

function render() {
  const currentTab = active?.owner?.startsWith(`${tab.id}:`);
  const currentDocument = active?.owner === `${tab.id}:${selection?.documentId}`;
  const switching = active?.state !== 'idle' && active?.sessionId && !currentDocument;
  const askLoopback = selection?.loopback?.state === 'prompt';
  const canRetry = selection?.corsFailed || selection?.startFailed;
  const canEnhance = selection?.canStart || selection?.corsRetry || canRetry;
  enabledState.textContent = enabled ? t('popupAutoEnabled') : t('popupAutoDisabled');
  limitsFieldset.disabled = busy || !sourceLimits;
  stats.disabled = busy || statsMode === undefined;
  boost.disabled = busy || gpuBoost === undefined;
  if (!busy) boost.checked = gpuBoost === true;
  if (!busy) stats.value = statsMode ?? 'off';
  if (sourceLimits && !busy) {
    for (const select of limitSelects) select.value = sourceLimits[select.name];
  }
  startButton.textContent = selection?.embeddedSite ? t('popupAuthorizeEmbedded') :
    askLoopback ? t('popupEnhanceVideo') : switching && canEnhance ? t('popupSwitchVideo') :
      canRetry ? t('popupRetryVideo') : canEnhance ? t('popupEnhanceVideo') : t('popupAutoEnhance');
  startButton.disabled = busy || !active || !/^https?:/.test(tab.url || '') || currentDocument ||
    (active.following && !selection?.embeddedSite && !askLoopback && !canEnhance) ||
    active.loopbackPending || active.state === 'stopping';
  restoreButton.disabled = busy || !(enabled || selection?.canStop || currentTab);
  loopbackSettings.hidden = !selection?.loopback?.settingsSite;
  loopbackSettings.disabled = busy;
  statusText.textContent = actionError || (active?.loopbackPending ?
    t('popupWaitingLoopback') : selection?.loopback?.status) ||
    (selection?.embeddedSite && t('popupEmbeddedDetected')) ||
    (active?.following && !currentDocument ? active.followStatus : switching ?
    currentTab ? t('popupPlayerChanged') :
      t('popupAnotherTab') :
    selection?.status || t('popupNoReadableVideo'));
}

async function refresh() {
  if (busy) return;
  const id = ++refreshId;
  const [page, backend] = await Promise.allSettled([
    request({ type: 'inspect', tabId: tab.id, popupId }),
    request({ type: 'status', tabId: tab.id }),
  ]);
  if (id !== refreshId || busy) return;
  selection = page.status === 'fulfilled' ? page.value : undefined;
  active = backend.status === 'fulfilled' ? backend.value : undefined;
  if (active) {
    enabled = active.enabled;
    sourceLimits = active.sourceLimits;
    statsMode = active.statsMode;
    gpuBoost = active.gpuBoost;
  }
  render();
  if (backend.status === 'rejected' || active?.unavailable || page.status === 'rejected') {
    statusText.textContent = actionError || active?.unavailable ||
      (backend.status === 'rejected' ? userMessage(backend.reason, 'popupWorkerUnavailable') : t('popupPageRestricted'));
  }
}

chrome.runtime.onMessage.addListener(message => {
  if (message.type === 'webvfg-refresh-popup' && message.tabId === tab?.id) void refresh();
});

async function run(action) {
  if (busy) return;
  busy = true;
  actionError = undefined;
  render();
  try {
    await action();
  } catch (error) {
    actionError = userMessage(error, 'popupActionFailed');
  } finally {
    busy = false;
    await refresh();
  }
}

startButton.addEventListener('click', () => run(async () => {
  if (active?.following && selection?.mediaPatchSite && !selection.loopback) {
    const { origin, documentId, mediaPatchSite, patchVideo } = selection;
    const { protocol, hostname } = new URL(origin);
    const origins = [...new Set([`${protocol}//${hostname}/*`, mediaPatchSite])];
    if (!await chrome.permissions.request({ origins }).catch(() => false)) {
      throw new LocalizedError(t('popupCdnPermissionDenied'));
    }
    await request({ type: 'patch-cors', tabId: tab.id, documentId, video: patchVideo, mediaSite: mediaPatchSite });
    return;
  }
  const { protocol, hostname } = new URL(tab.url);
  const embedded = selection?.embeddedSite;
  const needsSiteAccess = embedded || (!selection?.loopback &&
    (selection?.canStart || selection?.corsRetry || selection?.corsFailed || selection?.startFailed));
  const follow = request({ type: 'follow', tabId: tab.id, requestLoopback: true, embeddedSite: embedded });
  if (needsSiteAccess) {
    // Chrome may close this popup while it asks for access to the site.
    void follow.catch(() => {});
    const origins = [...new Set([`${protocol}//${hostname}/*`, embedded].filter(Boolean))];
    const allowed = await chrome.permissions.request({ origins }).catch(() => false);
    if (embedded && !allowed) throw new LocalizedError(t('popupEmbeddedPermissionDenied'));
  }
  if ((await follow).loopbackPending) window.close();
}));

restoreButton.addEventListener('click', () => run(async () => {
  await request({ type: 'stop' });
}));

loopbackSettings.addEventListener('click', () => {
  const site = selection?.loopback?.settingsSite;
  if (site) void run(() => chrome.tabs.create({ url: `chrome://settings/content/siteDetails?site=${encodeURIComponent(site)}` }));
});

boost.addEventListener('change', () => run(async () => {
  ({ gpuBoost } = await request({ type: 'gpu-boost', gpuBoost: boost.checked }));
}));

stats.addEventListener('change', () => run(async () => {
  ({ statsMode } = await request({ type: 'stats', mode: stats.value }));
}));

limitsFieldset.addEventListener('change', ({ target }) => run(async () => {
  ({ sourceLimits } = await request({ type: 'source-limits', [target.name]: Number(target.value) }));
}));

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new LocalizedError(t('popupNoTab'));
  const preferences = await request({ type: 'preferences' });
  enabled = preferences.enabled;
  sourceLimits = preferences.sourceLimits;
  statsMode = preferences.statsMode;
  gpuBoost = preferences.gpuBoost;
  render();
  await refresh();
  setInterval(refresh, 1600);
})().catch(error => { statusText.textContent = userMessage(error, 'popupActionFailed'); });
