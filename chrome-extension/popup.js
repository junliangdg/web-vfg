const { t, hlsPermissionMessage, LocalizedError, userMessage } = globalThis.webVfgI18n;
document.documentElement.lang = t('languageTag');
for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);

const autoEnhance = document.querySelector('#auto-enhance');
const playbackButton = document.querySelector('#playback-action');
const statusText = document.querySelector('#status');
const loopbackSettings = document.querySelector('#loopback-settings');
const stats = document.querySelector('#stats');
const statsChoices = stats.querySelectorAll('input');
const limitsFieldset = document.querySelector('#source-limits');
const limits = Array.from(limitsFieldset.querySelectorAll('.limit'), row => ({
  slider: row.querySelector('input'),
  output: row.querySelector('output'),
  ticks: Array.from(row.querySelectorAll('[data-value]')),
  previewing: false,
}));
let tab;
let selection;
let active;
let enabled;
let sourceLimits;
let statsMode;
let busy = false;
let refreshId = 0;
let actionError;
let refreshError;
const popupId = crypto.randomUUID();
const playbackLabels = {
  embedded: 'popupAuthorizeEmbedded',
  hls: 'popupAuthorizeHls',
  recover: 'popupRecoverHls',
  loopback: 'popupAuthorizeLoopback',
  retry: 'popupRetryVideo',
  switch: 'popupSwitchVideo',
  site: 'popupEnableSite',
};

async function request(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (!result || result.error) throw new LocalizedError(result?.error || t('popupWorkerUnavailable'));
  return result;
}

function renderLimit({ slider, output, ticks }) {
  const index = slider.valueAsNumber;
  const label = ticks[index].textContent;
  if (output.textContent === label) return;
  slider.setAttribute('aria-valuetext', label);
  slider.style.setProperty('--progress', `${100 * index / (ticks.length - 1)}%`);
  output.textContent = label;
  ticks.forEach((tick, step) => tick.toggleAttribute('data-current', step === index));
}

function syncLimit(limit) {
  const index = limit.ticks.findIndex(tick => Number(tick.dataset.value) === sourceLimits[limit.slider.name]);
  if (limit.slider.valueAsNumber !== index) limit.slider.valueAsNumber = index;
  renderLimit(limit);
}

function canFollowTab() {
  return /^https?:/.test(tab.url || '');
}

function playbackAction(switching) {
  if (selection?.embeddedSite) return 'embedded';
  if (selection?.loopback) return selection.loopback.state === 'prompt' ? 'loopback' : undefined;
  if (active.following && selection?.mediaPatchSite && selection.hlsPermission) return 'hls';
  if (selection?.failedHls) return active.following ? 'recover' : 'site';
  if (selection?.corsFailed || selection?.startFailed) return 'retry';
  if (selection?.canStart || selection?.corsRetry) {
    if (switching) return 'switch';
    if (!active.following) return 'site';
  }
}

function render() {
  const currentTab = active?.owner?.startsWith(`${tab.id}:`);
  const currentDocument = active?.owner === `${tab.id}:${selection?.documentId}`;
  const switching = active?.state !== 'idle' && active?.sessionId && !currentDocument;
  autoEnhance.disabled = busy || enabled === undefined;
  limitsFieldset.disabled = busy || !sourceLimits;
  stats.disabled = busy || statsMode === undefined;
  if (!busy) {
    autoEnhance.checked = enabled === true;
    for (const choice of statsChoices) choice.checked = choice.value === statsMode;
    if (sourceLimits) {
      for (const limit of limits) {
        if (!limit.previewing) syncLimit(limit);
      }
    }
  }
  const canAct = enabled && canFollowTab() && !currentDocument && active && !active.loopbackPending && active.state !== 'stopping';
  const action = canAct ? playbackAction(switching) : undefined;
  playbackButton.hidden = !action;
  playbackButton.disabled = busy || !action;
  playbackButton.dataset.action = action ?? '';
  if (action) {
    const label = t(playbackLabels[action]);
    if (playbackButton.textContent !== label) playbackButton.textContent = label;
  }
  loopbackSettings.hidden = !(canAct && selection?.loopback?.settingsSite);
  loopbackSettings.disabled = busy;
  const followStatus = enabled && ((active?.loopbackPending ?
    t('popupWaitingLoopback') : selection?.loopback?.status) ||
    (selection?.embeddedSite && t('popupEmbeddedDetected')) ||
    (action === 'hls' && hlsPermissionMessage(selection.hlsPermission)) ||
    (selection?.failedHls && selection.status) ||
    (action === 'switch' && t(currentTab ? 'popupPlayerChanged' : 'popupAnotherTab')) ||
    (active?.following && !currentDocument && active.followStatus));
  const status = actionError || refreshError || followStatus || selection?.status || t('popupNoReadableVideo');
  statusText.dataset.error = String(!!(actionError || refreshError));
  if (statusText.textContent !== status) statusText.textContent = status;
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
  }
  refreshError = active?.unavailable || (backend.status === 'rejected' ?
    userMessage(backend.reason, 'popupWorkerUnavailable') :
    page.status === 'rejected' ? t('popupPageRestricted') : undefined);
  render();
}

chrome.runtime.onMessage.addListener(message => {
  if (message.type === 'webvfg-refresh-popup' && message.tabId === tab?.id) void refresh();
});

async function run(action, control) {
  if (busy) return;
  const restoreFocus = control && document.activeElement === control;
  busy = true;
  ++refreshId;
  actionError = undefined;
  render();
  try {
    await action();
  } catch (error) {
    actionError = userMessage(error, 'popupActionFailed');
  } finally {
    busy = false;
    render();
    if (restoreFocus && document.activeElement === document.body) control.focus();
    await refresh();
  }
}

autoEnhance.addEventListener('change', () => run(async () => {
  if (autoEnhance.checked) {
    await request({ type: 'follow', tabId: canFollowTab() ? tab.id : undefined });
    enabled = true;
  } else {
    await request({ type: 'stop', popupId });
    enabled = false;
  }
}, autoEnhance));

playbackButton.addEventListener('click', () => run(async () => {
  const { action } = playbackButton.dataset;
  if (action === 'recover' || action === 'hls' || (action === 'retry' && active?.following && selection?.mediaPatchSite)) {
    const { origin, documentId, mediaPatchSite, patchVideo } = selection;
    const { protocol, hostname } = new URL(origin);
    const hlsSite = selection.hlsPermission?.site;
    const origins = hlsSite ? [hlsSite] : [...new Set([`${protocol}//${hostname}/*`, mediaPatchSite])];
    if (!await chrome.permissions.request({ origins }).catch(() => false)) {
      if (selection.failedHls) throw new LocalizedError(t('popupHlsRecoveryDenied'));
      throw new LocalizedError(t(hlsSite ? 'popupHlsPermissionDenied' : 'popupCdnPermissionDenied'));
    }
    await request({ type: 'patch-cors', tabId: tab.id, documentId, video: patchVideo, mediaSite: mediaPatchSite, hlsSite });
    return;
  }
  const { protocol, hostname } = new URL(tab.url);
  const embedded = action === 'embedded' ? selection.embeddedSite : undefined;
  const needsSiteAccess = action !== 'loopback';
  const follow = request({ type: 'follow', tabId: tab.id, requestLoopback: true, embeddedSite: embedded });
  if (needsSiteAccess) {
    // Chrome may close this popup while it asks for access to the site.
    void follow.catch(() => {});
    const origins = [...new Set([`${protocol}//${hostname}/*`, embedded].filter(Boolean))];
    const allowed = await chrome.permissions.request({ origins }).catch(() => false);
    if (embedded && !allowed) throw new LocalizedError(t('popupEmbeddedPermissionDenied'));
  }
  if ((await follow).loopbackPending) window.close();
}, playbackButton));

loopbackSettings.addEventListener('click', () => {
  const site = selection?.loopback?.settingsSite;
  if (site) void run(() => chrome.tabs.create({ url: `chrome://settings/content/siteDetails?site=${encodeURIComponent(site)}` }));
});

stats.addEventListener('change', ({ target }) => run(async () => {
  ({ statsMode } = await request({ type: 'stats', mode: target.value }));
}, target));

for (const limit of limits) {
  const { slider, ticks } = limit;
  slider.addEventListener('input', () => {
    limit.previewing = true;
    renderLimit(limit);
  });
  slider.addEventListener('pointercancel', () => {
    limit.previewing = false;
    if (!busy && sourceLimits) syncLimit(limit);
  });
  slider.addEventListener('change', () => {
    limit.previewing = false;
    const value = Number(ticks[slider.valueAsNumber].dataset.value);
    if (value === sourceLimits[slider.name]) return;
    return run(async () => {
      ({ sourceLimits } = await request({ type: 'source-limits', [slider.name]: value }));
    }, slider);
  });
}

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new LocalizedError(t('popupNoTab'));
  const preferences = await request({ type: 'preferences' });
  enabled = preferences.enabled;
  sourceLimits = preferences.sourceLimits;
  statsMode = preferences.statsMode;
  render();
  await refresh();
  setInterval(refresh, 1600);
})().catch(error => {
  statusText.dataset.error = 'true';
  statusText.textContent = userMessage(error, 'popupActionFailed');
});
