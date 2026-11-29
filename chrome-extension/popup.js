const startButton = document.querySelector('#start');
const restoreButton = document.querySelector('#restore');
const statusText = document.querySelector('#status');
const vsr = document.querySelector('#vsr');
const hdr = document.querySelector('#hdr');
const losslessHevc = document.querySelector('#losslessHevc');
const stats = document.querySelector('#stats');
const effects = [vsr, hdr, losslessHevc];
const savedEffects = Object.fromEntries(effects.map(({ id }) => [id, localStorage.getItem(`webvfg.effect.${id}`) === 'true']));
let tab;
let selection;
let active;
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
  startButton.textContent = switching && selection?.canStart ? '切换并增强' : selection?.canStart ? '增强当前视频' : '自动检测并增强';
  startButton.disabled = busy || !active || !/^https?:/.test(tab.url || '') || currentDocument || active.following || active.state === 'stopping';
  restoreButton.disabled = busy || !(selection?.canStop || currentTab || active?.following);
  const locked = busy || currentDocument || !!active?.following;
  for (const option of effects) {
    option.checked = (active?.followOptions ?? savedEffects)[option.id] === true;
    option.disabled = locked;
  }
  losslessHevc.disabled ||= vsr.checked || hdr.checked;
  statusText.textContent = actionError || (active?.following && !currentDocument ? active.followStatus : switching ?
    currentTab ? '检测到播放器变更，可切换到当前视频。' :
      '另一个标签页正在增强。检测到当前视频后会自动接管。' :
    selection?.status || '未找到可读取的网页视频。');
}

async function refresh() {
  const id = ++refreshId;
  const [page, backend] = await Promise.allSettled([
    request({ type: 'inspect', tabId: tab.id, vsr: vsr.checked, hdr: hdr.checked }),
    request({ type: 'status', tabId: tab.id }),
  ]);
  if (id !== refreshId || busy) return;
  selection = page.status === 'fulfilled' ? page.value : undefined;
  active = backend.status === 'fulfilled' ? backend.value : undefined;
  render();
  if (backend.status === 'rejected' || page.status === 'rejected') {
    statusText.textContent = actionError || (backend.status === 'rejected' ? backend.reason.message : 'Chrome 不允许在此页面读取视频。');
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
  const operation = request({ type: 'follow', tabId: tab.id, ...savedEffects, stats: stats.checked,
    losslessHevc: savedEffects.losslessHevc && !savedEffects.vsr && !savedEffects.hdr });
  void chrome.permissions.request({ origins: [`${protocol}//${hostname}/*`] }).catch(() => {});
  await operation;
}));

restoreButton.addEventListener('click', () => run(async () => {
  await Promise.all([
    request({ type: 'stop' }),
    selection?.canStop && chrome.tabs.sendMessage(tab.id, { type: 'webvfg-frame-stop' },
      { documentId: selection.documentId }).catch(() => {}),
  ]);
}));

stats.checked = localStorage.getItem('webvfg.showStats') === 'true';
stats.addEventListener('change', () => {
  localStorage.setItem('webvfg.showStats', String(stats.checked));
  if (tab) void request({ type: 'stats', tabId: tab.id, enabled: stats.checked }).catch(error => {
    statusText.textContent = error.message;
  });
});

for (const option of effects) {
  option.checked = savedEffects[option.id];
  option.addEventListener('change', () => {
    savedEffects[option.id] = option.checked;
    localStorage.setItem(`webvfg.effect.${option.id}`, String(option.checked));
    if ((option === vsr || option === hdr) && option.checked) {
      savedEffects.losslessHevc = losslessHevc.checked = false;
      localStorage.setItem('webvfg.effect.losslessHevc', 'false');
    }
    actionError = undefined;
    void refresh();
  });
}

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw Error('没有可用的 Chrome 标签页。');
  await refresh();
  setInterval(refresh, 1600);
})().catch(error => { statusText.textContent = error.message; });
