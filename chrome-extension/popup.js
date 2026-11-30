const startButton = document.querySelector('#start');
const restoreButton = document.querySelector('#restore');
const statusText = document.querySelector('#status');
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
  enabledState.textContent = enabled ? '自动增强已开启' : '自动增强已关闭';
  limitsFieldset.disabled = busy || !sourceLimits;
  if (sourceLimits && !busy) {
    for (const select of limitSelects) select.value = sourceLimits[select.name];
  }
  startButton.textContent = selection?.embeddedSite ? '授权检测嵌入视频' :
    switching && selection?.canStart ? '切换并增强' : selection?.canStart ? '增强当前视频' : '自动检测并增强';
  startButton.disabled = busy || !active || !/^https?:/.test(tab.url || '') || currentDocument ||
    (active.following && !selection?.embeddedSite) || active.state === 'stopping';
  restoreButton.disabled = busy || !(enabled || selection?.canStop || currentTab);
  statusText.textContent = actionError || (active?.following && !currentDocument ? active.followStatus : switching ?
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
  const { protocol, hostname } = new URL(tab.url);
  const embedded = selection?.embeddedSite;
  const origins = [...new Set([`${protocol}//${hostname}/*`, embedded].filter(Boolean))];
  const follow = active.following ? undefined : request({ type: 'follow', tabId: tab.id });
  const permission = chrome.permissions.request({ origins }).catch(() => false);
  await follow;
  if (embedded && !await permission) throw Error('未授权嵌入播放器站点。');
}));

restoreButton.addEventListener('click', () => run(async () => {
  await Promise.all([
    request({ type: 'stop' }),
    selection?.canStop && chrome.tabs.sendMessage(tab.id, { type: 'webvfg-frame-stop' },
      { documentId: selection.documentId }).catch(() => {}),
  ]);
}));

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
