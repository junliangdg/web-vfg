// Local-only Chrome experiment. Keep native control in Node, pass connection
// details only into the isolated extension world through the debugging pipe.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeFixture } from './native-host-fixture.mjs';
import { localChrome } from './local-readback-chrome.mjs';
import { recordDisplay } from './record-display.mjs';

const [file, folder, baseline, rate, workload, order = 'ABBA', phaseList] = process.argv.slice(2);
const display = process.env.WEBVFG_DISPLAY_TRACE === '1';
const widths = process.env.WEBVFG_DISPLAY_WIDTHS?.split(',').map(Number);
if (widths) assert.ok(display && widths.length === order.length && widths.every(w => [640, 960, 1280].includes(w)));
const phases = phaseList?.split(',').map(Number);
if (phases) assert.ok(phases.length === order.length && phases.every(ms => ms >= 0 && ms < 40));
const fps = Number(rate), busy = Number(workload);
const workloads = process.env.WEBVFG_DISPLAY_LOADS?.split(',').map(Number);
if (workloads) assert.ok(display && workloads.length === order.length && workloads.every(ms => ms >= 0 && ms < 40));
assert.ok(file && folder && baseline && [30,60].includes(fps) && busy >= 0 && busy < 40 && /^[AB]+$/.test(order));
const variants = [await readFile(baseline, 'utf8'), await readFile(new URL('../chrome-extension/frame-player.js', import.meta.url), 'utf8')];

function instrument(source, name) {
  const edit = (marker, replacement) => {
    assert.ok(source.includes(marker), marker);
    source = source.replace(marker, () => replacement);
  };
  const listener = source.indexOf('  chrome.runtime.onMessage.addListener');
  assert.ok(listener > 0);
  source = source.slice(0, listener) + '  globalThis.' + name + ' = { sourceCadence, start };\n})();';
  edit('    function report() {', '    globalThis.readCounts = () => ({ ...counters, waits: output?.quality().waits,' +
    ' dropped: outputVideo.getVideoPlaybackQuality().droppedVideoFrames, originalDrops: video.getVideoPlaybackQuality().droppedVideoFrames }); function report() {');
  for (const key of ['capture', 'presented', 'sendInput', 'render', 'updateBuffer']) {
    const signature = 'function ' + key + '(';
    edit(signature, 'function ' + key + '(...args) { const t = performance.now(); try { return inner_' + key + '(...args); }' +
      ' finally { timing("' + key + '", t, args[0], args[1]); } } function inner_' + key + '(');
  }
  return source;
}

async function measure({ direct, version, busy, fps, phase, display, width }) {
  const video = document.querySelector('video');
  if (display) {
    video.width = width;
    video.height = width * 9 / 16;
  }
  const anchorTime = display && performance.mark('webvfg-display-clock').startTime;
  const player = globalThis[version];
  const costs = {};
  let measuring = false;
  const events = [];
  globalThis.timing = (key, start, now, meta) => {
    if (!measuring) return;
    const duration = performance.now() - start;
    (costs[key] ??= []).push(duration);
    if (key === 'presented' || key === 'capture') events.push([key, start, duration, now, meta.mediaTime,
      meta.presentedFrames, meta.presentationTime, meta.expectedDisplayTime]);
    else if (key === 'sendInput') events.push([key, start, duration]);
  };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  player.sourceCadence(video);
  await video.play();
  const deadline = performance.now() + 12000;
  async function until(test) {
    while (!test()) {
      if (video.ended || performance.now() > deadline) throw Error('Playback window unavailable');
      await sleep(5);
    }
  }
  await until(() => player.sourceCadence(video).length === 10);
  if (video.videoWidth !== 1280 || video.videoHeight !== 720) throw Error('Expected landscape 720p');
  const session = player.start(video, { direct, statsMode: 'off', limits: { longSide: 1280, shortSide: 720, frameRate: fps } });
  let timer, loads = 0;
  try {
    await session.connect();
    await until(() => readCounts().drawn > 0);
    await until(() => video.currentTime >= 1.4);
    if (video.currentTime > 1.9) throw Error('Slow startup');
    const boundary = pts => new Promise(resolve => {
      function callback(now, meta) {
        if (meta.mediaTime < pts) { video.requestVideoFrameCallback(callback); return; }
        resolve({ at: performance.now(), submitted: meta.presentationTime, pts: meta.mediaTime, counters: readCounts() });
      }
      video.requestVideoFrameCallback(callback);
    });
    const anchor = await boundary(1.6);
    let next = anchor.submitted + (2 - anchor.pts) * 1000 - 320 + (phase ?? 0);
    function load() {
      if (measuring) loads++;
      const at = performance.now();
      const until = at + busy;
      while (performance.now() < until) {}
      if (measuring) events.push(['busy', at, performance.now() - at]);
      do { next += 40; } while (next <= performance.now());
      timer = setTimeout(load, next - performance.now());
    }
    if (busy) timer = setTimeout(load, next - performance.now());
    const start = await boundary(2);
    measuring = true;
    const end = await boundary(6);
    measuring = false;
    const elapsed = end.at - start.at;
    const delta = Object.fromEntries(Object.entries(end.counters).map(([k,v]) => [k, v - start.counters[k]]));
    const rates = Object.fromEntries(['sourceCallbacks','accepted','received','appended','compositorSubmitted','drawn'].map(k =>
      [k, +(delta[k] * 1000 / elapsed).toFixed(2)]));
    const times = Object.fromEntries(Object.entries(costs).map(([k, values]) => [k, {
      calls: values.length, ms: +values.reduce((a,b) => a+b,0).toFixed(3), max: +Math.max(...values).toFixed(3) }]));
    if (display && (document.hidden || !document.hasFocus())) throw Error('Local display window lost focus');
    const geometry = display && { width, dpr: devicePixelRatio, screen: [screen.width, screen.height],
      window: [screenX, screenY, outerWidth, outerHeight], viewport: [innerWidth, innerHeight],
      output: document.querySelector('[data-web-vfg]').getBoundingClientRect() };
    return { version, phase, busy, loads, start, end, elapsed, rates, times, delta, events, anchorTime, geometry };
  } finally { clearTimeout(timer); session.stop(); video.pause(); }
}

const { host, closed, rpc } = await nativeFixture();
let sessionId;
try {
  await localChrome({ file, folder, modes: Array.from(order, () => 'strict'), config: { fps, busy, seconds: 4, order, workloads, widths },
    display: display && recordDisplay,
    async setup({ extension, origin }) {
      await writeFile(join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Local scheduling', version: '1',
        content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['probe.js'], world: 'ISOLATED' }] }));
      const player = variants.map((source,i) => 'delete globalThis.webVfgFramePlayerInstalled;\n' + instrument(source, 'AB'[i])).join('\n');
      await writeFile(join(extension, 'probe.js'), 'if(location.origin === ' + JSON.stringify(origin) + ') {\n' +
        'globalThis.webVfgI18n = { t: k => k, LocalizedError: Error, userMessage: e => String(e) };\n' + player +
        '\nglobalThis.measure = ' + measure + '; }');
    },
    async onPage({ call, origin, index }) {
      if (sessionId) await rpc('stop', { sessionId });
      const config = await rpc('start', { origin, width: 1280, height: 720, gpuBoost: false });
      assert.ok(config.sessionId && !config.busy && config.directTicket && config.outputTicket);
      sessionId = config.sessionId;
      const direct = { port: config.port, ticket: config.directTicket, outputPort: config.outputPort, outputTicket: config.outputTicket };
      await call(`function (options) {
        measure(options).then(run => { document.documentElement.dataset.result = JSON.stringify({ done: true, runs: [run] }); },
          error => { document.documentElement.dataset.failure = error.name + ' ' + error.message; });
      }`, { direct, version: order[index], busy: workloads?.[index] ?? busy, fps, phase: phases?.[index],
        display, width: widths?.[index] ?? 1280 });
    },
    onRun({ version, rates, delta, times, loads }) {
      assert.ok(delta.nv12Inputs && (display || delta.drawn) && !delta.resets);
      console.log(JSON.stringify({ version, rates, drops: delta.queueDrops, waits: delta.waits, times, loads }));
    }
  });
} finally { host.stdin.end(); await closed; }
