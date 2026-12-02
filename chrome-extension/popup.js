const startButton = document.querySelector('#start');
const restoreButton = document.querySelector('#restore');
const statusText = document.querySelector('#status');
const loopbackSettings = document.querySelector('#loopback-settings');
const stats = document.querySelector('#stats');
const enabledState = document.querySelector('#enabled-state');
const limitsFieldset = document.querySelector('#source-limits');
const limitSelects = limitsFieldset.querySelectorAll('select');
let tab;
let selection;
let active;
let enabled = false;
let sourceLimits;
let busy = false;
let refreshId = 0;
let actionError;

async function request(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (!result || result.error) throw Error(result?.error || '扩展后台未响应。');
  return result;
}

function render() {
  const currentTab = active?.owner?.startsWith(`${tab.id}:`);
  const currentDocument = active?.owner === `${tab.id}:${selection?.documentId}`;
  const switching = active?.state !== 'idle' && active?.sessionId && !currentDocument;
  const askLoopback = selection?.loopback?.state === 'prompt';
  const canRetry = selection?.corsFailed || selection?.startFailed;
  const canEnhance = selection?.canStart || selection?.corsRetry || canRetry;
  enabledState.textContent = enabled ? '自动增强已开启' : '自动增强已关闭';
  limitsFieldset.disabled = busy || !sourceLimits;
  if (sourceLimits && !busy) {
    for (const select of limitSelects) select.value = sourceLimits[select.name];
  }
  startButton.textContent = selection?.embeddedSite ? '授权检测嵌入视频' :
    askLoopback ? '增强当前视频' : switching && canEnhance ? '切换并增强' :
      canRetry ? '重试增强' : canEnhance ? '增强当前视频' : '自动检测并增强';
  startButton.disabled = busy || !active || !/^https?:/.test(tab.url || '') || currentDocument ||
    (active.following && !selection?.embeddedSite && !askLoopback && !canEnhance) ||
    active.loopbackPending || active.state === 'stopping';
  restoreButton.disabled = busy || !(enabled || selection?.canStop || currentTab);
  loopbackSettings.hidden = !selection?.loopback?.settingsSite;
  loopbackSettings.disabled = busy;
  statusText.textContent = actionError || (active?.loopbackPending ?
    '正在等待 Chrome 回环网络授权。当前继续播放原视频。' : selection?.loopback?.status) ||
    (selection?.embeddedSite && '检测到可见的跨域嵌入框架。请先授权检测播放器。') ||
    (active?.following && !currentDocument ? active.followStatus : switching ?
    currentTab ? '检测到播放器变更，可切换到当前视频。' :
      '另一个标签页正在增强。检测到当前视频后会自动接管。' :
    selection?.status || '未找到可读取的网页视频。');
}

async function refresh() {
  const id = ++refreshId;
  const [page, backend] = await Promise.allSettled([
    request({ type: 'inspect', tabId: tab.id }),
    request({ type: 'status', tabId: tab.id }),
  ]);
  if (id !== refreshId || busy) return;
  selection = page.status === 'fulfilled' ? page.value : undefined;
  active = backend.status === 'fulfilled' ? backend.value : undefined;
  if (active) {
    enabled = active.enabled;
    sourceLimits = active.sourceLimits;
  }
  render();
  if (backend.status === 'rejected' || active?.unavailable || page.status === 'rejected') {
    statusText.textContent = actionError || active?.unavailable ||
      (backend.status === 'rejected' ? backend.reason.message : 'Chrome 不允许在此页面读取视频。');
  }
}

async function run(action) {
  if (busy) return;
  busy = true;
  actionError = undefined;
  render();
  try {
    await action();
  } catch (error) {
    actionError = error.message;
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
      throw Error('未授权访问当前视频的 CDN，原视频继续播放。');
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
    if (embedded && !allowed) throw Error('未授权嵌入播放器站点，当前继续播放原视频。');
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

stats.addEventListener('change', () => {
  if (tab) void request({ type: 'stats', enabled: stats.checked }).catch(error => {
    statusText.textContent = error.message;
  });
});

limitsFieldset.addEventListener('change', ({ target }) => run(async () => {
  ({ sourceLimits } = await request({ type: 'source-limits', [target.name]: Number(target.value) }));
}));

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw Error('没有可用的 Chrome 标签页。');
  const preferences = await request({ type: 'preferences' });
  enabled = preferences.enabled;
  sourceLimits = preferences.sourceLimits;
  const legacy = localStorage.getItem('webvfg.showStats');
  if (preferences.showStats === null && legacy !== null) {
    preferences.showStats = (await request({ type: 'stats', enabled: legacy === 'true', migrate: true })).showStats;
  }
  stats.checked = preferences.showStats === true;
  render();
  await refresh();
  setInterval(refresh, 1600);
})().catch(error => { statusText.textContent = error.message; });
