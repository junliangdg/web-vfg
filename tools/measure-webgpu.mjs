import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

const [port, presentMon, label = 'vfg', mode, targetUrl] = process.argv.slice(2);
const interactive = mode === '--interactive';
const profile = mode === '--profile';
const external = mode === '--page' || profile;
if (!port || !presentMon || !/^[a-z0-9-]+$/i.test(label) || (mode && !interactive && !external) ||
    (external && !targetUrl)) {
  throw Error('Usage: node tools/measure-webgpu.mjs CDP_PORT PRESENTMON LABEL [--interactive | --page URL | --profile URL]');
}
const duration = interactive ? '22' : '12';
const base = 'http://127.0.0.1:8770';
const remote = `http://127.0.0.1:${port}`;
const csv = `build/webgpu-display-${label}.csv`;
const qpcNow = () => Number(process.hrtime.bigint()) / 1e6;

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  let next = 0;
  const inflight = new Map();
  socket.onmessage = ({ data }) => {
    const result = JSON.parse(data);
    inflight.get(result.id)?.(result);
  };
  return {
    close: () => socket.close(),
    send(method, params) {
      return new Promise((resolve, reject) => {
        const id = ++next;
        const timer = setTimeout(() => { inflight.delete(id); reject(Error(`${method} timed out`)); }, 7000);
        inflight.set(id, response => {
          inflight.delete(id);
          clearTimeout(timer);
          if (response.error) reject(Error(response.error.message));
          else resolve(response.result);
        });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

const version = await (await fetch(`${remote}/json/version`)).json();
const targets = await (await fetch(`${remote}/json/list`)).json();
const target = targets.find(page => page.type === 'page' && page.url === (external ? targetUrl : `${base}/`));
if (!target) throw Error('Open the requested test page in the dedicated Chrome profile.');
const page = await connect(target.webSocketDebuggerUrl);
const browser = await connect(version.webSocketDebuggerUrl);
const state = async (expression, options = {}) => {
  const response = await page.send('Runtime.evaluate', { expression, returnByValue: true, ...options });
  if (response.exceptionDetails) throw Error(response.result.description || response.exceptionDetails.text);
  return response.result.value;
};

const stats = values => {
  const sorted = [...values].sort((first, second) => first - second);
  return Object.fromEntries([['p05', .05], ['median', .5], ['p95', .95]].map(([name, percentile]) =>
    [name, sorted.length ? +sorted[Math.floor((sorted.length - 1) * percentile)].toFixed(2) : null]));
};

function displayStats(content, earliest, latest, chromePids) {
  const [header, ...lines] = content.trim().split(/\r?\n/);
  const columns = header.replace(/^\uFEFF/, '').split(',');
  const chains = new Map();
  for (const line of lines) {
    const row = Object.fromEntries(line.split(',').map((value, index) => [columns[index], value]));
    const processId = Number(row.ProcessID);
    if (!chromePids.has(processId) && row.Application?.toLowerCase() !== 'dwm.exe') continue;
    const submitted = Number(row.CPUStartQPCTime);
    const duration = Number(row.DisplayLatency);
    const displayed = row.DisplayedTime !== 'NA' && Number.isFinite(duration);
    const time = displayed ? submitted + duration : submitted;
    if (!Number.isFinite(time) || time < earliest || time > latest) continue;
    const key = `${processId}/${row.SwapChainAddress}/${row.VidPnSourceId}/${row.LayerIndex}`;
    const chain = chains.get(key) || { address: row.SwapChainAddress, processId, application: row.Application,
      sourceId: row.VidPnSourceId, layerIndex: row.LayerIndex, shown: [], dropped: 0, modes: {}, presents: [] };
    chain.presents.push(submitted);
    if (displayed) {
      chain.shown.push(Math.round(time * 1000) / 1000);
      chain.modes[row.PresentMode] = (chain.modes[row.PresentMode] || 0) + 1;
    } else chain.dropped++;
    chains.set(key, chain);
  }
  return [...chains.values()].map(({ shown, presents, ...chain }) => {
    shown = [...new Set(shown)].sort((first, second) => first - second);
    presents.sort((first, second) => first - second);
    const seconds = shown.length > 1 ? (shown.at(-1) - shown[0]) / 1000 : 0;
    const submitSeconds = presents.length > 1 ? (presents.at(-1) - presents[0]) / 1000 : 0;
    const countPerSecond = Array.from({ length: Math.floor(seconds) }, (_, index) => {
      const low = shown[0] + index * 1000;
      return shown.filter(time => time >= low && time < low + 1000).length;
    });
    return { ...chain, submitted: presents.length, submitFps: submitSeconds > 0 ? (presents.length - 1) / submitSeconds : null,
      displayed: shown.length, seconds, fps: seconds > 0 ? (shown.length - 1) / seconds : null,
      firstQpcMs: shown[0], lastQpcMs: shown.at(-1), countPerSecond,
      displayIntervalsMs: stats(shown.slice(1).map((value, index) => value - shown[index])) };
  }).sort((first, second) => second.displayed - first.displayed);
}

let profiling = false;
try {
  const chromeProcesses = (await browser.send('SystemInfo.getProcessInfo')).processInfo;
  const gpu = chromeProcesses.find(process => process.type === 'GPU');
  const visible = await state('document.visibilityState');
  if (visible !== 'visible') throw Error('Bring the dedicated Chrome test window to the foreground.');
  let executionContextId;
  if (!external && process.env.WEBVFG_FRAME_TOKEN) {
    await page.send('Page.reload');
    await wait(800);
    const authorized = await fetch(`${base}/ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.WEBVFG_FRAME_TOKEN}` }, body: JSON.stringify({ origin: base,
        vsr: process.env.WEBVFG_VSR === '1', hdr: process.env.WEBVFG_HDR === '1' }) });
    if (!authorized.ok) throw Error('Fixture backend did not authorize the test.');
    const { ticket } = await authorized.json();
    const tree = await page.send('Page.getFrameTree');
    ({ executionContextId } = await page.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'webvfg-benchmark' }));
    const source = await readFile('chrome-extension/frame-player.js', 'utf8');
    await state(`globalThis.chrome = {runtime:{onMessage:{addListener:listener=>{globalThis.webVfgBenchmarkListener=listener}}}}; ${source}`, { contextId: executionContextId });
    await state(`new Promise(reply => webVfgBenchmarkListener({type:'webvfg-frame-start',ticket:${JSON.stringify(ticket)}},null,reply))`,
      { contextId: executionContextId, awaitPromise: true });
  }
  console.log('Waiting for WebGPU readiness in the existing video element.');
  const expiry = Date.now() + 35000;
  let ready;
  while (Date.now() < expiry && !ready) {
    ready = await state(`document.querySelector('[data-web-vfg]')?.dataset.report || null`);
    if (!ready) {
      const failure = await state('document.documentElement.dataset.webVfgLastStatus');
      if (failure) throw Error(failure);
      await wait(250);
    }
  }
  if (!ready) throw Error('No WebGPU session became ready.');
  const videoSelector = external ? `document.querySelector('[data-web-vfg]')?.nextElementSibling` : `document.querySelector('#video')`;
  const observer = await state(`(() => {
    const video = ${videoSelector};
    if (!(video instanceof HTMLVideoElement)) throw Error('The active video could not be identified.');
    window.webVfgFixture = {video, initialSource:video.currentSrc, events:[]};
    window.webVfgFixtureController?.abort();
    const controller = window.webVfgFixtureController = new AbortController();
    for(const name of ['playing','seeking','seeked','pause','loadstart','waiting','ended','volumechange','pointerenter','pointerleave','focusin','focusout']) {
      video.addEventListener(name,()=>webVfgFixture.events.push({name, at:performance.now(), pts:video.currentTime,
        muted:video.muted, volume:video.volume}),{signal:controller.signal});
    }
    const layerState = () => ({ at:performance.now(), originalHidden:video.style.opacity==='0' ||
      document.querySelector('[data-web-vfg]')?.dataset.sourcePictureSuppressed==='true', hovered:video.matches(':hover'),
      focused:document.activeElement===video, objectPosition:getComputedStyle(video).objectPosition });
    const changes = [];
    const layers = new MutationObserver(() => changes.push(layerState()));
    layers.observe(video, {attributes:true, attributeFilter:['style']});
    controller.signal.addEventListener('abort', () => layers.disconnect(), {once:true});
    webVfgFixture.layerState = () => ({ current:layerState(), changes });
    return { timeOrigin:performance.timeOrigin, hdr:matchMedia('(dynamic-range: high)').matches };
  })()`);
  if (!external) await state(`(async()=>{const video=document.querySelector('#video');video.currentTime=0;await video.play();return true})()`, { awaitPromise: true, userGesture: true });
  else if (await state('webVfgFixture.video.paused')) throw Error('Play the video with its own player before recording.');
  if (profile) {
    await state(`document.querySelector('[data-web-vfg]').dispatchEvent(new Event('webvfg-profile'))`);
    profiling = true;
  }
  await wait(1800);
  const beforeClock = qpcNow();
  const layerStart = await state('webVfgFixture.layerState().current');
  const afterClock = qpcNow();
  const pageQpcOffset = (beforeClock + afterClock) / 2 - layerStart.at;
  const cpuStart = profile ? (await browser.send('SystemInfo.getProcessInfo')).processInfo : [];
  const start = qpcNow();
  let stop = start;
  if (interactive) console.log('Recording player controls now; keep the test window in the foreground.');
  if (presentMon !== '-') {
    const capture = spawn(presentMon, ['--process_name', 'chrome.exe', '--process_name', 'dwm.exe', '--v2_metrics',
      '--write_display_metadata', '--qpc_time_ms', '--timed', duration, '--terminate_after_timed', '--no_track_input', '--no_console_stats',
      '--session_name', `WebVfgGpu${process.pid}`, '--output_file', csv], { stdio: 'inherit', windowsHide: true });
    const [code] = await once(capture, 'exit');
    if (code) throw Error(`PresentMon exited ${code}.`);
    stop = qpcNow();
  } else {
    await wait(Number(duration) * 1000);
    stop = qpcNow();
  }
  const cpuFinish = profile ? (await browser.send('SystemInfo.getProcessInfo')).processInfo : [];
  const report = await state(`(() => {
    const canvas = document.querySelector('[data-web-vfg]');
    canvas?.dispatchEvent(new Event('webvfg-measure'));
    const video=${videoSelector} || webVfgFixture.video;
    return {raw:JSON.parse(canvas?.dataset.report || document.documentElement.dataset.webVfgLastReport || '{}'),
      source:video.currentSrc, sameSource:video.currentSrc===webVfgFixture.initialSource, sameElement:video===webVfgFixture.video,
      visible:document.visibilityState, playing:!video.paused, controls:video.controls,
      audioBytes:video.webkitAudioDecodedByteCount, canvasVisible:!!canvas && getComputedStyle(canvas).display!=='none' && getComputedStyle(canvas).visibility!=='hidden',
      events:webVfgFixture.events, layers:webVfgFixture.layerState()};
  })()`);
  if (!report.raw.samples?.length) throw Error(`No enhanced frames: ${JSON.stringify(report)}`);
  const samples = report.raw.samples.filter(sample => pageQpcOffset + sample[0] >= start && pageQpcOffset + sample[0] <= stop);
  if (samples.length < 2) throw Error('Too few enhanced frames during the capture window.');
  let stages;
  if (profile) {
    if (!report.raw.profile?.transport.length) throw Error('No transport samples. Reload the extension and start from its popup.');
    const stageStats = rows => {
      const selected = rows.filter(row => pageQpcOffset + row.at >= start && pageQpcOffset + row.at <= stop);
      const fields = new Set(selected.flatMap(Object.keys));
      return { count: selected.length, ...Object.fromEntries(Array.from(fields)
        .filter(key => key === 'ms' || key.endsWith('Ms') || /payloadBytes$/i.test(key))
        .map(key => [key, stats(selected.map(row => row[key]).filter(Number.isFinite))])) };
    };
    const { capture, transport, serverSends, webgpu, gpuDone, mse = [] } = report.raw.profile;
    const sendDurations = new Map((serverSends ?? []).map(([id, ...metrics]) => [id, metrics]));
    const replies = transport.map(row => {
      const [wsSendAwaitMs, vfgMs, ingressQueueMs, d3d11UploadMs, inputInteropMs, vfgInferenceMs, midpointWaitMs, mappingCopyMs] =
        sendDurations.get(row.packetId) ?? [];
      return wsSendAwaitMs === undefined ? row : { ...row, wsSendAwaitMs,
        vfgMs: row.vfgMs ?? vfgMs, ingressQueueMs, mappingCopyMs, d3d11UploadMs, inputInteropMs, vfgInferenceMs, midpointWaitMs,
        chromeAfterSendMs: row.wsToChromeMs - wsSendAwaitMs };
    });
    const cpu = cpuFinish.flatMap(({ id, type, cpuTime }) => {
      const before = cpuStart.find(process => id === process.id);
      return before ? [{ id, type, percentOfOneCore: (cpuTime - before.cpuTime) * 1e5 / (stop - start) }] : [];
    });
    stages = { capture: stageStats(capture), firstReply: stageStats(replies.filter(row => row.first)),
      allReplies: stageStats(replies), webgpu: stageStats(webgpu), gpuQueueCompletion: stageStats(gpuDone),
      hevcEncode: stageStats(replies.flatMap(row => (row.encodeMs ?? []).map(encodeMs => ({ at: row.at, encodeMs })))),
      mse: stageStats(mse), cpu };
  }
  const seconds = (samples.at(-1)[0] - samples[0][0]) / 1000;
  const chains = presentMon === '-' ? [] : displayStats(await readFile(csv, 'utf8'), start, stop,
    new Set([...chromeProcesses, ...cpuFinish].map(process => process.id)));
  const display = chains.filter(chain => chain.application.toLowerCase() === 'chrome.exe');
  const desktopDisplay = chains.filter(chain => chain.application.toLowerCase() === 'dwm.exe');
  const bins = [];
  for (let low = samples[0][0]; low + 1000 <= samples.at(-1)[0]; low += 1000) {
    bins.push(samples.filter(sample => sample[0] >= low && sample[0] < low + 1000).length);
  }
  const flashes = samples.filter((sample, index) => !report.raw.settings.hdr && index > 0 && sample[7] >= 220 &&
    samples[index - 1][7] < 200 && Math.abs(sample[1] - Math.round(sample[1] / 2000) * 2000) < 85);
  let seek = null;
  if (!interactive && !external) {
    const actual = await state(`(async()=>{const video=webVfgFixture.video;const done=new Promise(resolve=>video.addEventListener('seeked',resolve,{once:true}));video.currentTime=22;await done;return video.currentTime;})()`, { awaitPromise: true });
    await wait(850);
    seek = { requested: 22, actual, ...await state(`(() => {const video=webVfgFixture.video;const canvas=document.querySelector('canvas[data-web-vfg]');
      canvas?.dispatchEvent(new Event('webvfg-measure'));const raw=JSON.parse(canvas?.dataset.report||'{}');return {pts:video.currentTime,lastEnhancedPtsMs:raw.samples?.at(-1)?.[1],playing:!video.paused};})()`) };
  }
  if (executionContextId) await state(`new Promise(reply => webVfgBenchmarkListener({type:'webvfg-frame-stop'},null,reply))`,
    { contextId: executionContextId, awaitPromise: true });
  const restoration = executionContextId ? await state(`(() => { const video=document.querySelector('#video');return {
    removed:!document.querySelector('canvas[data-web-vfg]'), sameSource:video.currentSrc===webVfgFixture.initialSource,
    sameElement:video===webVfgFixture.video, playing:!video.paused }; })()`) : null;
  const summary = { browser: version.Browser, gpuPid: gpu.id, hdrDisplay: observer.hdr,
    ...report, clock: { pageQpcOffset, calibrationRoundTripMs: afterClock - beforeClock, start, stop },
    layers: { start: layerStart, end: report.layers.current, changes: report.layers.changes.filter(change => change.at >= layerStart.at) },
    raw: { settings: report.raw.settings, counters: report.raw.counters, renderer: report.raw.renderer,
      sourceWidth: report.raw.sourceWidth, sourceHeight: report.raw.sourceHeight, nominalSourceFps: report.raw.nominalSourceFps,
      media: report.raw.media },
    seek, restoration, stages,
    canvasSubmissions: { count: samples.length, seconds, fps: (samples.length - 1) / seconds, countPerSecond: bins,
      synthetic: samples.filter(sample => sample[2]).length,
      captureAndRoundTripMs: stats(samples.map(sample => sample[3])), workerRoundTripMs: stats(samples.map(sample => sample[4])),
      ...(report.raw.renderer?.output === 'MSE' ? { videoDecodeMs: stats(samples.map(sample => sample[8]).filter(Number.isFinite)) } :
        { drawCpuMs: stats(samples.map(sample => sample[8]).filter(Number.isFinite)) }),
      captureCopyMs: stats(samples.map(sample => sample[9]).filter(Number.isFinite)),
      videoDelayMs: stats(samples.map(sample => sample[5])), videoBehindAudioMediaClockMs: stats(samples.map(sample => sample[6])),
      flashes: flashes.length, flashBehindToneMediaClockMs: stats(flashes.map(sample => sample[1] + sample[6] - Math.round(sample[1] / 2000) * 2000)) },
    display, desktopDisplay };
  await writeFile(`build/webgpu-report-${label}.json`, JSON.stringify({ ...summary, samples }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  if (profiling) await state(`document.querySelector('[data-web-vfg]')?.dispatchEvent(new Event('webvfg-profile-stop'))`).catch(() => {});
  page.close();
  browser.close();
}
