// Local-only Chrome probe for isolated-world VideoFrame readback. No Host or network upload.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localChrome, productionPacker } from './local-readback-chrome.mjs';

function copyWorker() {
  self.onmessage = async ({ data: { frame, packet, options, id } }) => {
    try {
      const start = performance.now();
      await frame.copyTo(new Uint8Array(packet, 12), options);
      self.postMessage({ id, packet, workerMs: performance.now() - start }, [packet]);
    } catch (error) {
      self.postMessage({ id, error: String(error) });
    } finally { frame.close(); }
  };
  self.postMessage({ ready: true });
}

// Runs as a static MV3 ISOLATED content script. Only the harness reads the final metrics.
async function run(workerText, config, packSharedPixels) {
  const video = document.querySelector('video');
  const violations = [];
  document.addEventListener('securitypolicyviolation', event => violations.push(event.effectiveDirective));
  const blob = URL.createObjectURL(new Blob([workerText], { type: 'text/javascript' }));
  const deadline = (promise, ms = 2500) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('timeout')), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
  const make = () => new VideoFrame(new Uint8Array([50, 75, 100, 125, 128, 128]),
    { format: 'NV12', codedWidth: 2, codedHeight: 2, timestamp: 0 });
  async function open(url, type) {
    const worker = new Worker(url, { type });
    try {
      await deadline(new Promise((resolve, reject) => {
        worker.onerror = event => { event.preventDefault(); reject(Error(event.message || 'worker load failed')); };
        worker.onmessage = ({ data }) => data.ready && resolve();
      }));
      return worker;
    } catch (error) { worker.terminate(); throw error; }
  }
  const transfer = (worker, frame, packet, options) => deadline(new Promise((resolve, reject) => {
    worker.onmessageerror = () => reject(Error('messageerror'));
    worker.onmessage = ({ data }) => data.error ? reject(Error(data.error)) : resolve(data.packet);
    worker.postMessage({ frame, packet, options }, [frame, packet]);
  }));
  const tests = {};
  let selected;
  if (!config.packOnly) {
    for (const [name, url] of [['blob', blob], ['extension', chrome.runtime.getURL('copy.js')]]) {
      for (const type of ['classic', 'module']) {
        let worker;
        const frame = make();
        try {
          worker = await open(url, type);
          const packet = await transfer(worker, frame, new ArrayBuffer(18));
          const bytes = Array.from(new Uint8Array(packet, 12));
          if (bytes.join() !== '50,75,100,125,128,128' || frame.codedWidth) throw Error('wrong pixels or transfer');
          tests[name + type] = 'ok';
          selected ??= { url, type };
        } catch (error) { tests[name + type] = String(error); }
        finally { frame.close(); worker?.terminate(); }
      }
    }
    const sample = make();
    try {
      tests.messageControl = await deadline(chrome.runtime.sendMessage({ bytes: new Uint8Array([42]) }));
      tests.messageFrame = await deadline(chrome.runtime.sendMessage({ frame: sample }));
    } catch (error) { tests.messageFrame = String(error); }
    finally { sample.close(); }
  }
  const strict = location.pathname === '/strict';
  const result = { strict, tests, violations, runs: [] };
  const persist = () => { document.documentElement.dataset.result = JSON.stringify(result); };
  persist();
  if (video.readyState < 2) await deadline(new Promise(resolve => video.onloadeddata = resolve), 10000);
  const { fps, start, seconds } = config;
  if (start + seconds >= video.duration) throw Error('Choose an interval ending before the last video frame');
  const width = video.videoWidth, height = video.videoHeight;
  result.size = [width, height];
  const options = { format: 'RGBA', colorSpace: 'srgb' };
  // loadeddata / seeked can precede the first presented image in headless Chrome.
  const firstFrame = new Promise((resolve, reject) => video.requestVideoFrameCallback(() => {
    try { resolve(new VideoFrame(video, { timestamp: 0 })); } catch (error) { reject(error); }
  }));
  await video.play();
  const frame = await deadline(firstFrame);
  video.pause();
  result.format = frame.format;
  result.color = frame.colorSpace.toJSON();
  let worker;
  if (selected) worker = await open(selected.url, selected.type);
  URL.revokeObjectURL(blob);
  const variants = ['rgba'];
  if (['NV12','I420'].includes(frame.format)) variants.push('native');
  result.equality = {};
  for (const format of variants) {
    const opt = format === 'rgba' ? options : undefined;
    const bytes = frame.allocationSize(opt);
    const pixels = new Uint8Array(bytes);
    await frame.copyTo(pixels, opt);
    if (!worker) continue;
    const other = new Uint8Array(await transfer(worker, frame.clone(), new ArrayBuffer(12 + bytes), opt), 12);
    result.equality[format] = pixels.length === other.length && pixels.every((value, i) => value === other[i]);
    if (!result.equality[format]) throw Error('pixel mismatch: ' + format);
  }
  frame.close();
  persist();
  async function measure(format, useWorker, busy, words) {
    const shared = format === 'native' && result.format === 'NV12';
    const bytes = width * height * (format === 'rgba' ? 4 : 1.5);
    const pages = Math.ceil(bytes / 65536);
    const pool = Array.from({ length: 2 }, () => ({ packet: new ArrayBuffer(12 + bytes),
      pixels: shared ? new Uint8Array(new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true }).buffer, 0, bytes) : null }));
    const opt = format === 'rgba' ? options : undefined;
    let from, until, before, after, waiting = 0, error, timer;
    const rows = [], slots = new Map();
    const finish = (slot, packet, workerMs) => {
      const { row } = slot;
      slot.packet = packet;
      row.ready = performance.now();
      row.workerMs = workerMs;
      row.sample = new Uint8Array(packet, 12)[1000];
      slots.delete(row.id);
      pool.push(slot);
    };
    if (worker) worker.onmessage = ({ data }) => {
      if (data.error) error = data.error;
      else finish(slots.get(data.id), data.packet, data.workerMs);
    };
    video.currentTime = start - .5;
    await deadline(new Promise(resolve => video.onseeked = resolve));
    const done = new Promise((resolve, reject) => {
      function capture(now, metadata) {
        const pts = metadata.mediaTime;
        if (pts + .00001 >= start + seconds || error) {
          until = now;
          after = video.getVideoPlaybackQuality();
          resolve();
          return;
        }
        video.requestVideoFrameCallback(capture);
        if (pts + .00001 < start) return;
        if (!before) { from = now; before = video.getVideoPlaybackQuality(); }
        const row = { pts, id: metadata.presentedFrames, now, begin: performance.now() };
        rows.push(row);
        const slot = pool.pop();
        if (!slot) { waiting++; return; }
        slot.row = row;
        slots.set(row.id, slot);
        const frame = new VideoFrame(video, { timestamp: Math.round(pts * 1e6) });
        const packet = slot.packet;
        try {
          if (useWorker) {
            worker.postMessage({ frame, packet, id: row.id, options: opt }, [frame, packet]);
          } else {
            frame.copyTo(slot.pixels ?? new Uint8Array(packet, 12), opt).then(() => {
              const pack = performance.now();
              if (words) packSharedPixels(packet, 12, slot.pixels);
              else if (slot.pixels) new Uint8Array(packet, 12).set(slot.pixels);
              row.pack = performance.now() - pack;
              finish(slot, packet);
            }).catch(reject).finally(() => frame.close());
          }
          row.sync = performance.now() - row.begin;
        } catch (error) { frame.close(); reject(error); }
      }
      video.requestVideoFrameCallback(capture);
    });
    if (busy) {
      // Fixed wall-clock load. Skip past missed deadlines so the load cannot accumulate.
      let next = performance.now();
      function load() {
        const stop = performance.now() + busy;
        while (performance.now() < stop) {}
        do { next += 40; } while (next <= performance.now());
        timer = setTimeout(load, next - performance.now());
      }
      load();
    }
    try {
      await video.play();
      await deadline(done, seconds * 1000 + 7000);
    } finally { clearTimeout(timer); video.pause(); }
    await deadline(new Promise(resolve => {
      function check() { if (error || !slots.size) resolve(); else setTimeout(check, 5); }
      check();
    }));
    if (error) throw Error(error);
    const missed = rows.slice(1).reduce((sum, row, i) => sum + row.id - rows[i].id - 1, 0);
    const completed = rows.filter(row => row.ready !== undefined);
    if (!completed.length) throw Error('No complete frames');
    const tail = fn => {
      const sorted = completed.map(fn).sort((a,b) => a-b);
      return [.5,.95,.99].map(p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(3));
    };
    return { format, useWorker, busy, words, expected: fps * seconds, callbacks: rows.length, missed,
      dropped: after.droppedVideoFrames - before.droppedVideoFrames, waiting, completed: completed.length,
      callbackFps: +(rows.length * 1000 / (until - from)).toFixed(2),
      mainMs: tail(row => row.sync + (row.pack || 0)), readyMs: tail(row => row.ready - row.begin),
      totalMainMs: +completed.reduce((sum, row) => sum + row.sync + (row.pack || 0), 0).toFixed(2), rows };
  }
  if (config.packOnly) {
    if (result.format !== 'NV12') throw Error('Pack comparison requires NV12');
    for (const busy of [0, config.busy]) {
      for (const words of [false, true, true, false]) {
        result.runs.push(await measure('native', false, busy, words));
        persist();
      }
    }
  } else for (const format of variants) {
    if (config.stressOnly && format !== 'rgba') continue;
    const loads = config.stressOnly ? [config.busy] : worker && format === 'rgba' ? [0, config.busy] : [0];
    for (const busy of loads) {
      for (const useWorker of worker ? [false, true, true, false] : [false]) {
        result.runs.push(await measure(format, useWorker, busy));
        persist();
      }
    }
  }
  worker?.terminate();
  result.done = true;
  persist();
}

const args = process.argv.slice(2);
const [file, folder, fps = '30', start = '74', seconds = '4', busy = '21'] = args.filter(arg => !arg.startsWith('--'));
assert.ok(file && folder, 'Usage: node tools/check-worker-readback.mjs video.mp4 new-directory [fps start seconds busyMs] [--stress-only|--pack]');
const config = { fps: +fps, start: +start, seconds: +seconds, busy: +busy, stressOnly: args.includes('--stress-only'), packOnly: args.includes('--pack') };
assert.ok([30, 60].includes(config.fps) && config.start >= 1 && config.seconds > 0 && config.busy > 0 && config.busy < 40);
await localChrome({ file, folder, config, modes: config.packOnly ? ['strict'] : config.stressOnly ? ['ordinary'] : ['strict', 'ordinary'],
  onRun({ rows, ...metrics }) { console.log(JSON.stringify(metrics)); },
  async setup({ extension, origin }) {
    const workerText = '(' + copyWorker + ')()';
    const packer = config.packOnly ? await productionPacker() : 'undefined';
    const matches = ['http://127.0.0.1/*'];
    await writeFile(join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Readback probe', version: '1',
      message_serialization: 'structured_clone', background: { service_worker: 'echo.js' },
      web_accessible_resources: [{ resources: ['copy.js'], matches }],
      content_scripts: [{ matches, js: ['probe.js'], world: 'ISOLATED' }] }));
    await writeFile(join(extension, 'copy.js'), workerText);
    await writeFile(join(extension, 'echo.js'), 'chrome.runtime.onMessage.addListener((m,s,reply) => reply({typed: m.bytes instanceof Uint8Array, frame: m.frame?.format ?? null}));');
    await writeFile(join(extension, 'probe.js'), 'if(location.origin === ' + JSON.stringify(origin) + ') (' + run + ')(' +
      JSON.stringify(workerText) + ',' + JSON.stringify(config) + ',' + packer + ').catch(error=>document.documentElement.dataset.failure=String(error.stack || error))');
  }
});
