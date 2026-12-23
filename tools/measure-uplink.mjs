import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const [file, presentMon, output, fps = '30'] = process.argv.slice(2);
const sourceFps = Number(fps);
const strictCsp = process.env.WEBVFG_BENCH_STRICT_CSP === '1';
assert.ok(file && presentMon && output,
  'Usage: node tools/measure-uplink.mjs <sample.mp4|YouTube watch URL> <PresentMon.exe> <new-report-dir> [source-fps]');
assert.ok(Number.isInteger(sourceFps) && sourceFps >= 1 && sourceFps <= 60, 'Use an integer source frame rate up to 60 FPS.');
const watch = URL.parse(file);
const youtube = watch?.origin === 'https://www.youtube.com' && watch.pathname === '/watch' && watch.searchParams.has('v');
const heightTarget = Number(process.env.WEBVFG_BENCH_HEIGHT ?? 1440);
assert.ok(!youtube || [720, 1080, 1440, 2160].includes(heightTarget), 'Invalid YouTube resolution target.');
const source = youtube ? '#movie_player video.html5-main-video:not([data-web-vfg])' : 'video:not([data-web-vfg])';
const selectSource = `document.querySelector(${JSON.stringify(source)})`;
let extensionPath = fileURLToPath(new URL('../build/native-player/chrome-extension', import.meta.url));
await stat(join(extensionPath, 'manifest.json')).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  throw Error('Generate the development extension first with cmake --preset windows-dev.');
});
const dir = resolve(output);
await mkdir(dir);
const checkPixels = process.env.WEBVFG_UPLINK_VERIFY_PIXELS === '1';
const sampleNv12 = process.env.WEBVFG_UPLINK_SAMPLE_NV12 === '1';
const traceMse = process.env.WEBVFG_MSE_TRACE === '1';
const traceChrome = process.env.WEBVFG_UPLINK_CHROME_TRACE === '1';
const traceTasks = traceChrome && process.env.WEBVFG_UPLINK_TRACE_TASK_FLOW === '1';
const traceNetwork = traceChrome || process.env.WEBVFG_UPLINK_NETLOG === '1';
const unguardedReadback = process.env.WEBVFG_UPLINK_UNGUARDED_READBACK === '1';
const deferredSend = process.env.WEBVFG_UPLINK_DEFER_SEND === '1';
const readbackSlots = Number(process.env.WEBVFG_BENCH_READBACK_SLOTS ?? 2);
assert.ok([1, 2].includes(readbackSlots), 'Use one or two readback slots.');
const leadOverride = process.env.WEBVFG_MSE_TARGET_MS;
const startupOverride = process.env.WEBVFG_MSE_STARTUP_MS;
const expectedTransport = 'direct';
assert.ok(!process.env.WEBVFG_BENCH_TRANSPORT || process.env.WEBVFG_BENCH_TRANSPORT === expectedTransport,
  'Only direct WebSocket transport is supported.');
assert.ok(!(checkPixels && traceMse), 'Pixel and MSE trace diagnostics must run separately.');
assert.ok(!traceChrome || (youtube && !checkPixels && !traceMse && !sampleNv12),
  'Chrome uplink tracing requires its own direct YouTube run.');
assert.ok(!sampleNv12 || (youtube && !checkPixels && !traceMse), 'NV12 sampling requires its own YouTube run.');
for (const value of [leadOverride, startupOverride]) {
  assert.ok(value === undefined || (/^\d+$/.test(value) && Number(value) <= 100),
    'MSE test overrides require an integer from 0 to 100 ms.');
}
const size = youtube ? undefined : (await stat(file)).size;
const server = youtube ? undefined : createServer((request, response) => {
  if (request.url !== '/sample.mp4') {
    response.setHeader('Content-Type', 'text/html');
    if (strictCsp) response.setHeader('Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; media-src 'self' blob:; worker-src 'none'; frame-src 'none'; connect-src 'none'");
    return response.end('<!doctype html><title>Web VFG benchmark</title><video controls playsinline src="/sample.mp4" style="display:block;width:960px;height:540px;object-fit:contain"></video>');
  }
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
  const start = range ? +range[1] : 0;
  const end = range?.[2] ? Math.min(+range[2], size - 1) : size - 1;
  if (start > end) {
    response.writeHead(416, { 'Content-Range': `bytes */${size}` });
    return response.end();
  }
  response.writeHead(range ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1, ...(range && { 'Content-Range': `bytes ${start}-${end}/${size}` }) });
  const stream = createReadStream(file, { start, end });
  stream.on('error', error => response.destroy(error));
  response.on('close', () => stream.destroy());
  stream.pipe(response);
});
if (server) await new Promise(ready => server.listen(0, '127.0.0.1', ready));
const url = youtube ? `https://www.youtube.com/watch?v=${encodeURIComponent(watch.searchParams.get('v'))}` : `http://127.0.0.1:${server.address().port}/`;
const chrome = spawn(`${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`, [
  '--no-first-run', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  '--disable_vp_super_resolution', '--disable_vp_auto_hdr',
  ...(traceNetwork ? [`--log-net-log=${join(dir, 'chrome-netlog.json')}`] : []),
  ...(youtube ? ['--lang=en-US'] : []),
  `--user-data-dir=${join(dir, 'chrome-profile')}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env: { ...process.env,
  ...(checkPixels && { WEBVFG_INGRESS_TRACE: dir, WEBVFG_INGRESS_HASH: '1', WEBVFG_HEVC_REFERENCE: join(dir, 'before-nvenc.nv12') }),
  ...(traceNetwork && { WEBVFG_UPLINK_TRACE_SOCKET_READS: '1' }),
} });
const chromeClosed = once(chrome, 'close');
chrome.stdio[3].on('error', () => {});
const pending = new Map();
const observers = new Map();
const media = {};
let id = 0, etw;
const messageParts = [];
chrome.stdio[4].setEncoding('utf8');
chrome.stdio[4].on('data', data => {
  // A detailed frame report can span many pipe reads. Scan each chunk only once.
  let start = 0;
  for (let split; (split = data.indexOf('\0', start)) !== -1;) {
    messageParts.push(data.slice(start, split));
    const message = JSON.parse(messageParts.join(''));
    messageParts.length = 0;
    start = split + 1;
    pending.get(message.id)?.(message);
    observers.get(message.method)?.(message.params);
    if (message.method === 'Media.playerPropertiesChanged') {
      const player = media[message.params.playerId] ??= {};
      for (const property of message.params.properties) player[property.name] = property.value;
    }
  }
  if (start < data.length) messageParts.push(data.slice(start));
});
function command(method, params = {}, sessionId) {
  return new Promise((done, reject) => {
    const current = ++id;
    const timer = setTimeout(() => { pending.delete(current); reject(Error(`${method} timed out`)); }, 10000);
    pending.set(current, message => {
      clearTimeout(timer);
      pending.delete(current);
      if (message.error) reject(Error(`${method}: ${message.error.message}`));
      else done(message.result);
    });
    chrome.stdio[3].write(JSON.stringify({ id: current, method, params, sessionId }) + '\0');
  });
}
async function until(check, label, timeout = 12750) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await wait(150);
  } while (Date.now() < deadline);
  throw Error(`Timed out waiting for ${label}`);
}
const attach = async targetId => (await command('Target.attachToTarget', { targetId, flatten: true })).sessionId;
async function evaluate(session, expression, userGesture = false) {
  const result = await command('Runtime.evaluate', { expression, userGesture, awaitPromise: true, returnByValue: true }, session);
  if (result.exceptionDetails) throw Error(result.result.description || result.exceptionDetails.text);
  return result.result.value;
}
async function click(session, selector) {
  const point = await until(() => evaluate(session, `(() => {
    const element=document.querySelector(${JSON.stringify(selector)}), rect=element?.getBoundingClientRect();
    return element && !element.disabled && rect.width ? {x:rect.left+rect.width/2,y:rect.top+rect.height/2} : null;
  })()`), selector);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await command('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, session);
  }
}
const qpc = () => Number(process.hrtime.bigint()) / 1e6;
const csv = join(dir, 'present.csv');

async function youtubeSource(session) {
  const js = (expression, gesture) => evaluate(session, expression, gesture);
  const player = "document.querySelector('#movie_player')";
  await until(async () => js(`(() => {
    const reject = [...document.querySelectorAll('button')].find(button => button.offsetWidth && /reject all|拒绝全部/i.test(button.textContent));
    if (reject) { reject.click(); return false; }
    const video = ${selectSource}, player = ${player};
    if (player?.classList.contains('ad-showing')) {
      document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button-modern')?.click();
      return false;
    }
    if (video?.paused) void video.play().catch(() => {});
    return video?.readyState >= 2 && player?.getAvailableQualityLevels?.().length > 0;
  })()`, true), 'YouTube content after consent or ad', 45000);
  const rect = await js(`${player}.getBoundingClientRect().toJSON()`);
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x + rect.width / 2, y: rect.y + rect.height - 15 }, session);
  await js("document.querySelector('.ytp-settings-button').click()", true);
  const items = "[...document.querySelectorAll('.ytp-settings-menu .ytp-menuitem')].filter(row => row.offsetWidth)";
  const chosen = await until(() => js(`(() => {
    const row = ${items}.find(row => /quality|画质|畫質|品質/i.test(row.querySelector('.ytp-menuitem-label')?.textContent));
    if (!row) return false;
    row.click();
    return true;
  })()`), 'YouTube quality menu');
  assert.ok(chosen);
  const options = await until(() => js(`(() => {
    const labels = ${items}.map(row => row.innerText.trim().replace(/\\s+/g, ' '));
    return labels.some(label => /\\d+p/i.test(label)) && labels;
  })()`), 'YouTube quality choices');
  await writeFile(join(dir, 'youtube-tracks.json'), JSON.stringify({ title: await js('document.title'), options }, null, 2));
  console.log('YouTube quality:', options.join(' | '));
  const pattern = sourceFps === 60 ? `^${heightTarget}p\\s*60\\b` : `^${heightTarget}p(?!\\s*(?:50|60)\\b)`;
  const option = options.find(label => new RegExp(pattern, 'i').test(label));
  assert.ok(option, `No YouTube ${heightTarget}p${sourceFps} track (menu: ${options.join(', ')}).`);
  await js(`${items}.find(row => row.innerText.trim().replace(/\\s+/g, ' ') === ${JSON.stringify(option)}).click()`, true);
  await until(() => js(`(() => {const video = ${selectSource}; return video?.videoHeight === ${heightTarget} && !video.paused &&
    !video.mediaKeys && video.readyState >= 3 && !${player}.classList.contains('ad-showing');})()`), `playing YouTube ${option}`, 35000);
  await js(`${selectSource}.volume = .05`);
  const observed = await js(`new Promise(resolve => {
    const video = ${selectSource};
    const intervals = [];
    let last;
    function observe(now, meta) {
      if (last && meta.mediaTime > last.mediaTime) intervals.push((meta.mediaTime - last.mediaTime) /
        Math.max(1, meta.presentedFrames - last.presentedFrames));
      last = meta;
      if (intervals.length < 30) video.requestVideoFrameCallback(observe);
      else resolve(1 / intervals.sort((first, second) => first - second)[Math.floor(intervals.length / 2)]);
    }
    video.requestVideoFrameCallback(observe);
  })`);
  console.log(`Locked ${option}, source cadence ${observed.toFixed(2)} FPS`);
  assert.ok(Math.abs(observed / sourceFps - 1) < .03, 'The selected YouTube track does not have the requested frame rate.');
}

function samplePixelHashes() {
  const reader = VideoFrame.prototype.copyTo;
  const output = window.outputHashes = [];
  const sha = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte =>
    byte.toString(16).padStart(2, '0')).join('');
  new MutationObserver((records, observer) => {
    const video = document.querySelector('video[data-web-vfg]');
    if (!video) return;
    observer.disconnect();
    async function next(now, metadata) {
      const tick = Math.round(metadata.mediaTime * 90000);
      if (metadata.mediaTime < .75) video.requestVideoFrameCallback(next);
      if (tick === 0 || metadata.mediaTime >= .75) return;
      const frame = new VideoFrame(video, { timestamp: Math.round(metadata.mediaTime * 1e6) });
      try {
        const bytes = new Uint8Array(frame.allocationSize());
        await reader.call(frame, bytes);
        let nv12 = bytes;
        if (frame.format === 'I420') {
          const y = frame.visibleRect.width * frame.visibleRect.height;
          nv12 = new Uint8Array(bytes.length);
          nv12.set(bytes.subarray(0, y));
          for (let offset = 0; offset < y / 4; ++offset) {
            nv12[y + 2 * offset] = bytes[y + offset];
            nv12[y + 2 * offset + 1] = bytes[y + y / 4 + offset];
          }
        } else if (frame.format !== 'NV12') throw Error(frame.format);
        output.push([tick, await sha(nv12)]);
      } catch (err) { output.push([tick, String(err)]); }
      finally { frame.close(); }
    }
    video.requestVideoFrameCallback(next);
  }).observe(document.body, { childList: true, subtree: true });
}

try {
  const version = await command('Browser.getVersion');
  const gpuInfo = (await command('SystemInfo.getInfo')).gpu;
  for (const feature of ['disable_vp_super_resolution', 'disable_vp_auto_hdr']) assert.ok(gpuInfo.driverBugWorkarounds.includes(feature));
  if (readbackSlots === 1 || checkPixels || sampleNv12 || deferredSend || unguardedReadback || leadOverride !== undefined || startupOverride !== undefined) {
    const instrumented = join(dir, 'test-extension');
    await cp(extensionPath, instrumented, { recursive: true });
    extensionPath = instrumented;
    const playerPath = join(extensionPath, 'frame-player.js');
    let player = (await readFile(playerPath, 'utf8')).replaceAll('\r\n', '\n');
    if (readbackSlots === 1) {
      const marker = 'const readbackConcurrency = 2;';
      assert.ok(player.includes(marker));
      player = player.replace(marker, 'const readbackConcurrency = 1;');
    }
    if (unguardedReadback) {
      const marker = 'const protectUplinkReadback = true;';
      assert.ok(player.includes(marker));
      player = player.replace(marker, 'const protectUplinkReadback = false;');
    }
    if (deferredSend) {
      const setup = '    let waitingInput;';
      const drain = '        ready.complete = active && input.epoch === epoch && ready.copiedAt !== undefined;\n        if (!ready.complete) releaseReadback(ready);\n        drainCapture();';
      assert.ok(player.includes(setup) && player.includes(drain));
      player = player.replace(setup, `${setup}\n    let captureDrainPosted = false;`).replace(drain, `        ready.complete = active && input.epoch === epoch && ready.copiedAt !== undefined;
        if (!ready.complete) releaseReadback(ready);
        if (!globalThis.scheduler) drainCapture();
        else if (!captureDrainPosted) {
          captureDrainPosted = true;
          scheduler.postTask(() => {
            captureDrainPosted = false;
            drainCapture();
          }, { priority: 'user-blocking', signal: listeners.signal }).catch(() => { captureDrainPosted = false; });
        }`);
    }
    if (leadOverride !== undefined) {
      const marker = /const asyncHevcTargetLeadMs = \d+;/;
      assert.match(player, marker);
      player = player.replace(marker, `const asyncHevcTargetLeadMs = ${Number(leadOverride)};`);
    }
    if (startupOverride !== undefined) {
      const marker = /const asyncHevcStartupMs = \d+;/;
      assert.match(player, marker);
      player = player.replace(marker, `const asyncHevcStartupMs = ${Number(startupOverride)};`);
    }
    const send = '    function sendInput(ready) {';
    const marker = '        stream.send(packet);';
    if (checkPixels) {
      assert.ok(player.includes(send) && player.includes(marker));
      const append = '      output.append(new Uint8Array(data, prefixSize + 24), hevcEntries, hevcDuration / 90000);';
      assert.ok(player.includes(append));
      player = player.replace(send, `    const inputHashes = [];
${send}`).replace(marker, `        if ((formatFlags & 2) && inputHashes.length < 24) {
          inputHashes.push(crypto.subtle.digest('SHA-256', new Uint8Array(packet, inputPrefix)).then(digest =>
            [Math.round(input.pts * 1000), Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('')]));
          if (inputHashes.length === 24) Promise.all(inputHashes).then(hashes => {
            outputVideo.dataset.inputHashes = JSON.stringify(hashes);
          });
        }
${marker}`).replace(append, `        const ticks = JSON.parse(outputVideo.dataset.outputTicks || '[]');
        if (ticks.length < 32) outputVideo.dataset.outputTicks = JSON.stringify([...ticks, ...hevcEntries.map(entry => entry.tick)].slice(0, 32));
${append}`);
    }
    if (sampleNv12) {
      assert.ok(player.includes(send) && player.includes(marker));
      player = player.replace(send, `    const nv12Samples = [];
${send}`).replace(marker, `        if ((formatFlags & 2) && input.pts >= 16000 && input.pts < 24000 && nv12Samples.length < 32) {
          nv12Samples.push({ pts: input.pts, bytes: new Blob([new Uint8Array(packet, inputPrefix)]) });
        } else if (input.pts >= 24000 && nv12Samples.length && !outputVideo.dataset.nv12Frames) {
          outputVideo.dataset.nv12Frames = JSON.stringify(nv12Samples.map(({ pts, bytes }) => [pts, URL.createObjectURL(bytes)]));
        }
${marker}`);
    }
    await writeFile(playerPath, player);
  }
  const { id: extension } = await command('Extensions.loadUnpacked', { path: extensionPath });
  const loopbackPermission = 'granted';
  await command('Browser.setPermission', { origin: new URL(url).origin,
    permission: { name: 'loopback-network' }, setting: loopbackPermission });
  const tabUrl = youtube ? 'about:blank#webvfg-benchmark' : url;
  const tab = await command('Target.createTarget', { url: tabUrl, forTab: true });
  const page = await until(async () => (await command('Target.getTargets')).targetInfos.find(target => target.type === 'page' && target.url === tabUrl), 'sample tab');
  const session = await attach(page.targetId);
  const { windowId } = await command('Browser.getWindowForTarget', { targetId: tab.targetId });
  await command('Browser.setWindowBounds', { windowId, bounds: { windowState: 'maximized' } });
  const chromePid = (await command('SystemInfo.getProcessInfo')).processInfo.find(process => process.type === 'browser').id;
  async function foreground(raise = false) {
    for (let attempt = 0; attempt < (raise ? 3 : 1); ++attempt) {
      const child = spawn('powershell.exe', ['-NoProfile', '-File', resolve('tools/chrome-benchmark-focus.ps1'), '-ChromeProcessId', chromePid,
        ...(raise ? ['-BringToFront'] : [])], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
      if ((await once(child, 'close'))[0] === 0) return;
      if (raise) await command('Page.bringToFront', {}, session);
    }
    throw Error('The test Chrome must own the visible foreground window');
  }
  const snapshot = () => evaluate(session, `(() => {
    const source=${selectSource}, out=document.querySelector('[data-web-vfg]');
    out?.dispatchEvent(new Event('webvfg-measure'));
    const q=source.getVideoPlaybackQuality();
    return { now:performance.now(), pts:source.currentTime, src:source.currentSrc, audio:source.webkitAudioDecodedByteCount,
      controls:source.controls || ${youtube} && !!document.querySelector('.ytp-play-button'), muted:source.muted,
      sourceReady:source.readyState, ad:document.querySelector('#movie_player')?.classList.contains('ad-showing'),
      visibility:document.visibilityState, size:[source.videoWidth,source.videoHeight],
      sourceQuality:{total:q.totalVideoFrames,dropped:q.droppedVideoFrames}, visible:out?.dataset.sourcePictureSuppressed==='true',
      status:document.documentElement.dataset.webVfgLastStatus, report:JSON.parse(out?.dataset.report||'null') };
  })()`);
  async function popup() {
    await command('Extensions.triggerAction', { id: extension, targetId: tab.targetId });
    const target = await until(async () => (await command('Target.getTargets')).targetInfos.find(target =>
      target.url === `chrome-extension://${extension}/popup.html`), 'real extension popup');
    return attach(target.targetId);
  }
  await command('Media.enable', {}, session);
  await command('Page.bringToFront', {}, session);
  if (youtube) {
    const navigation = await command('Page.navigate', { url }, session);
    assert.ok(!navigation.errorText, navigation.errorText);
  }
  await foreground(true);
  if (youtube) {
    await youtubeSource(session);
    assert.equal(await evaluate(session,
      "navigator.permissions.query({ name: 'loopback-network' }).then(permission => permission.state)"), loopbackPermission);
  } else {
    await until(() => evaluate(session, `${selectSource}?.readyState >= 2`), 'source decoder');
    await evaluate(session, `(() => { const video=${selectSource}; video.volume=.05; void video.play(); })()`, true);
  }
  if (checkPixels) await evaluate(session, `(${samplePixelHashes.toString()})()`);
  const menu = await popup();
  const [width, height] = (await snapshot()).size;
  const resolution = Math.max(Math.max(width, height) * 9 / 16, Math.min(width, height));
  for (const [name, minimum] of [['resolution', resolution], ['frameRate', sourceFps]]) {
    const selector = JSON.stringify(`#source-limits input[name="${name}"]`);
    const value = await until(() => evaluate(menu, `(() => {
      const slider = document.querySelector(${selector});
      if (!slider || slider.matches(':disabled')) return;
      const steps = [...slider.closest('.limit').querySelectorAll('[data-value]')].map(tick => Number(tick.dataset.value));
      const index = steps.findIndex(step => step >= Math.max(steps[slider.valueAsNumber], ${minimum}));
      if (index === -1) throw Error('The sample exceeds the supported source limits.');
      if (slider.valueAsNumber !== index) {
        slider.valueAsNumber = index;
        slider.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return steps[index];
    })()`), `${name} options`);
    await until(() => evaluate(menu, `document.querySelector(${selector} + ':not(:disabled)') &&
      chrome.runtime.sendMessage({ type: 'preferences' }).then(result => result.sourceLimits.${name} === ${value})`), `saved ${name} threshold`);
  }
  await until(() => evaluate(menu, `(async () => {
    const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const selection = await chrome.runtime.sendMessage({ type: 'inspect', tabId: currentTab.id });
    return selection.canStart && !selection.loopback;
  })()`), 'current video eligible for enhancement');
  const selection = await evaluate(menu, `({ stats: document.querySelector('#stats input:checked')?.value })`);
  assert.deepEqual(selection, { stats: 'off' });
  assert.equal(await evaluate(menu, "document.querySelector('#auto-enhance').checked"), false);
  await click(menu, '#auto-enhance');
  await command('Page.bringToFront', {}, session);
  const viewport = await evaluate(session, '[innerWidth, innerHeight]');
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: viewport[0] - 15, y: viewport[1] - 15 }, session);
  await until(async () => {
    const state = await snapshot();
    if (state.status) throw Error(state.status);
    return state.visible;
  }, 'HEVC output', youtube ? 30000 : undefined);
  const transport = (await snapshot()).report.transport;
  console.log('HEVC output:', transport);
  assert.equal(transport, expectedTransport);
  await foreground(true);
  if (youtube) {
    await evaluate(session, `${selectSource}.currentTime = 9`);
    await until(async () => {
      const state = await snapshot();
      return state.visible && !state.ad && state.sourceReady >= 3 && state.pts >= 12;
    }, 'steady YouTube playback after seek', 30000);
  }
  await evaluate(session, "document.querySelector('[data-web-vfg]').dispatchEvent(new Event('webvfg-profile'))");
  await until(() => evaluate(session, `${selectSource}.currentTime >= ${youtube ? 15 : 4.8}`), 'steady source segment');
  const processes = (await command('SystemInfo.getProcessInfo')).processInfo;
  const gpuPid = processes.find(process => process.type === 'GPU').id;
  let traceComplete, anchor;
  if (traceMse || traceChrome) {
    traceComplete = new Promise(done => observers.set('Tracing.tracingComplete', done));
    await command('Tracing.start', { traceConfig: { recordMode: 'recordUntilFull', traceBufferSizeInKb: 262144,
      includedCategories: traceChrome ? ['toplevel', 'netlog', 'mojom', 'ipc', 'devtools.timeline', 'blink.user_timing',
        ...(traceTasks ? ['toplevel.flow'] : [])] :
        ['media', 'gpu', 'blink.user_timing'] }, transferMode: 'ReturnAsStream' });
    anchor = await evaluate(session, `performance.mark('${traceChrome ? 'webvfg-uplink-clock' : 'webvfg-mse-clock'}').startTime`);
  }
  const start = await snapshot();
  const fromQpc = qpc();
  if (!checkPixels) {
    etw = spawn(resolve(presentMon), ['--process_id', String(gpuPid), '--v2_metrics', '--write_display_metadata', '--qpc_time_ms',
      '--timed', '10', '--terminate_after_timed', '--no_track_input', '--no_console_stats', '--session_name', `WebVfgUplink${process.pid}`,
      '--output_file', csv], { windowsHide: true, stdio: 'inherit' });
    assert.equal((await once(etw, 'close'))[0], 0);
  } else {
    await wait(350);
  }
  const untilQpc = qpc();
  const finish = await snapshot();
  if (sampleNv12) {
    const samples = await evaluate(session, "JSON.parse(document.querySelector('[data-web-vfg]').dataset.nv12Frames || '[]')");
    assert.equal(samples.length, 32);
    const bytes = [];
    for (const [pts, url] of samples) {
      const parts = await evaluate(session, `(async () => {
        const bytes = new Uint8Array(await (await fetch(${JSON.stringify(url)})).arrayBuffer());
        const parts = [];
        for (let offset = 0; offset < bytes.length; offset += 262144) parts.push(bytes.subarray(offset, offset + 262144).toBase64());
        URL.revokeObjectURL(${JSON.stringify(url)});
        return parts;
      })()`);
      bytes.push(...parts.map(part => Buffer.from(part, 'base64')));
    }
    await writeFile(join(dir, 'source.nv12'), Buffer.concat(bytes));
    await writeFile(join(dir, 'source-pts.json'), JSON.stringify(samples.map(([pts]) => pts)));
  }
  await foreground();
  if (traceComplete) {
    await command('Tracing.end');
    const { stream, dataLossOccurred } = await traceComplete;
    assert.ok(!dataLossOccurred && stream, 'Chrome trace incomplete');
    const chunks = [];
    let part;
    do {
      part = await command('IO.read', { handle: stream, size: 1024 * 1024 });
      chunks.push(part.base64Encoded ? Buffer.from(part.data, 'base64') : Buffer.from(part.data));
    } while (!part.eof);
    await command('IO.close', { handle: stream });
    await writeFile(join(dir, traceChrome ? 'chrome-uplink-trace.json' : 'mse-trace.json'), Buffer.concat(chunks));
  }
  const hashes = checkPixels ? await evaluate(session, `(() => {const data=document.querySelector('[data-web-vfg]').dataset;
    return { input:JSON.parse(data.inputHashes), ticks:JSON.parse(data.outputTicks), output:window.outputHashes };})()`) : undefined;
  await writeFile(join(dir, 'run.json'), JSON.stringify({ version, sourceFps, url, sample: youtube ? url : resolve(file), selection, gpuPid, fromQpc, untilQpc,
    sourceWindow: youtube ? [16, 24] : undefined, expectedTransport, loopbackPermission, strictCsp: strictCsp && !youtube,
    anchor: traceMse ? anchor : undefined, chromeUplinkAnchor: traceChrome ? anchor : undefined, deferredSend, unguardedReadback,
    readbackSlots, testUpload: process.env.WEBVFG_TEST_UPLOAD,
    leadOverride: leadOverride === undefined ? null : Number(leadOverride),
    startupOverride: startupOverride === undefined ? null : Number(startupOverride), media, start, finish }));
  assert.equal(finish.status, undefined);
  assert.equal(finish.report.settings.pixelFormat, 'hevc-lossless');
  assert.equal(finish.report.settings.asyncUplink, true);
  assert.ok(Math.abs(finish.report.nominalSourceFps / sourceFps - 1) < .03, 'The measured source frame rate must match the argument.');
  if (leadOverride !== undefined) assert.equal(Math.round(finish.report.media.targetLeadMs), Number(leadOverride));
  assert.equal(finish.report.transport, expectedTransport);
  assert.deepEqual(finish.size, start.size);
  if (youtube) {
    assert.deepEqual(finish.size, [heightTarget * 16 / 9, heightTarget]);
    assert.ok(start.pts < 16 && finish.pts >= 24 && !start.ad && !finish.ad, 'The YouTube run did not cover the fixed media window.');
  }
  assert.equal(finish.src, start.src);
  assert.equal(finish.visibility, 'visible');
  assert.ok(start.visible && finish.visible && finish.controls && !finish.muted && finish.audio > start.audio);
  const count = key => finish.report.counters[key] - start.report.counters[key];
  assert.equal(count('nv12Inputs') + count('i420Inputs') + count('rgbaInputs'), count('sent'));
  if (checkPixels || sampleNv12) assert.equal(count('nv12Inputs'), count('sent'));
  const sizes = { NV12: 1.5, I420: 1.5, RGBA: 4 };
  const formats = new Map(finish.report.profile.capture.map(row => [row.sourceId, row.format]));
  for (const row of finish.report.profile.transport) {
    if (row.capturedAt < start.now || row.capturedAt >= finish.now) continue;
    const format = formats.get(row.sourceId);
    assert.ok(Object.hasOwn(sizes, format), 'Missing input format for group ' + row.sourceId);
    assert.equal(row.inputPayloadBytes, sizes[format] * finish.report.settings.inputWidth * finish.report.settings.inputHeight);
  }
  const hardwareTracks = Object.values(media).filter(player => player.kVideoDecoderName === 'D3D11VideoDecoder')
    .flatMap(player => JSON.parse(player.kVideoTracks ?? '[]'));
  assert.ok(hardwareTracks.some(track => track.codec === 'hevc'), 'HEVC must use D3D11 hardware decode');
  if (!youtube) assert.ok(hardwareTracks.some(track => ['h264', 'av1'].includes(track.codec)),
    'The H.264 or AV1 sample must use D3D11 hardware decode');
  const restore = await popup();
  await until(() => evaluate(restore, "document.querySelector('#auto-enhance:enabled')?.checked"), 'automatic enhancement on');
  await click(restore, '#auto-enhance');
  await command('Page.bringToFront', {}, session);
  await until(async () => {
    const state = await snapshot();
    return !state.report && state.src === start.src && state.controls && state.audio > finish.audio;
  }, 'restore original video');
  await writeFile(join(dir, 'restored.txt'), 'Original video source, audio and controls preserved.\n');
  if (checkPixels) {
    const trace = await until(async () => (await readdir(dir)).find(name => name.startsWith('ingress-')), 'backend ingress hashes');
    const { hashes: admitted } = JSON.parse(await readFile(join(dir, trace), 'utf8'));
    assert.equal(hashes.input.length, 24);
    assert.deepEqual(hashes.input, admitted);
    const reference = await readFile(join(dir, 'before-nvenc.nv12'));
    const lumaBytes = finish.size[0] * finish.size[1];
    const frameBytes = lumaBytes * 3 / 2;
    assert.equal(reference.byteLength, hashes.ticks.length * frameBytes);
    assert.ok(reference.subarray(lumaBytes, frameBytes).some(value => value !== 0),
      'The first NV12 frame has an all-zero UV plane before encoding.');
    const referenceHashes = hashes.ticks.map((_, index) => createHash('sha256')
      .update(reference.subarray(index * frameBytes, (index + 1) * frameBytes)).digest('hex'));
    const comparisons = hashes.output.flatMap(([tick, hash]) => {
      const index = hashes.ticks.indexOf(tick);
      if (index < 0 || index + 1 === referenceHashes.length) return [];
      const match = hash === referenceHashes[index] ? 'same-tick' : hash === referenceHashes[index + 1] ? 'next-frame' : 'mismatch';
      return [{ tick, index, match }];
    });
    hashes.comparisons = comparisons;
    await writeFile(join(dir, 'pixels.json'), JSON.stringify(hashes));
    const sameTick = comparisons.filter(frame => frame.match === 'same-tick').length;
    assert.ok(sameTick >= 16 && comparisons.every(frame => frame.match !== 'mismatch'), JSON.stringify(comparisons));
    console.log(`${hashes.input.length} byte-identical input NV12 frames; ${sameTick} HEVC output frames match by PTS, ${comparisons.length - sameTick} match only the next frame`);
  }
  console.log(`Saved ${join(dir, 'run.json')}`);
} catch (error) {
  await writeFile(join(dir, 'failure.txt'), error.stack);
  throw error;
} finally {
  if (etw?.exitCode === null) etw.kill();
  try {
    await command('Browser.close').catch(() => chrome.kill());
    if (traceNetwork) await chromeClosed;
  } finally {
    server?.closeAllConnections();
    server?.close();
  }
}
