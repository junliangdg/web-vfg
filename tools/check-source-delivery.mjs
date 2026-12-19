// Test the *actual* images exposed by a numbered, local CFR video, independent of media clocks.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localChrome } from './local-readback-chrome.mjs';

async function identify(frame, buffer) {
  const at = performance.timeOrigin + performance.now();
  try {
    const rect = { x: 0, y: 16, width: 320, height: 2 };
    const layout = await frame.copyTo(buffer, { rect });
    const stride = ['NV12', 'I420', 'I420A'].includes(frame.format) ? 1 : 4;
    let id = 0;
    for (let bit = 0; bit < 10; bit++) {
      if (buffer[layout[0].offset + (32 * bit + 16) * stride] > 128) id |= 1 << bit;
    }
    return { at, id, stamp: frame.timestamp / 1000, format: frame.format };
  } finally { frame.close(); }
}

async function readTrack(readable, identify, emit) {
  const reader = readable.getReader();
  const pixels = new Uint8Array(4096);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      emit(await identify(value, pixels));
    }
  } finally { reader.releaseLock(); }
}

async function probe(config, identify, readTrack) {
  const video = document.querySelector('video');
  const { fps, start, seconds, suite } = config;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const event = (element, type) => new Promise(resolve => element.addEventListener(type, resolve, { once: true }));
  if (video.readyState < 2) await event(video, 'loadeddata');
  const strict = location.pathname === '/strict';
  const tests = { stream: typeof video.captureStream, processor: typeof MediaStreamTrackProcessor,
    longTasks: PerformanceObserver.supportedEntryTypes.includes('longtask'), strict };
  const result = { tests, runs: [] };
  const persist = () => { document.documentElement.dataset.result = JSON.stringify(result); };
  const origin = performance.timeOrigin;
  const windowRows = rows => rows.filter(row => row.id >= start * fps && row.id < (start + seconds) * fps);
  const count = rows => new Set(windowRows(rows).map(row => row.id)).size;
  const overlay = video.cloneNode();
  overlay.style.cssText = 'position:absolute;left:8px;top:8px;pointer-events:none';
  overlay.muted = true;
  const longTasks = [];
  const observer = new PerformanceObserver(list => longTasks.push(...list.getEntries().map(e => [origin + e.startTime, e.duration])));
  if (tests.longTasks) observer.observe({ type: 'longtask' });
  async function measure(mode, busy) {
    const trackMode = ['reader', 'worker'].includes(mode);
    const cover = ['overlay', 'hidden'].includes(mode);
    const source = [], track = [], tasks = [], pending = new Set();
    const errors = [];
    let worker, reader, timer, stream, ticket, before, after;
    const pixels = Array.from({ length: 6 }, () => new Uint8Array(4096));
    if (cover) {
      document.body.append(overlay);
      if (overlay.readyState < 2) await event(overlay, 'loadeddata');
      overlay.currentTime = .25;
      await event(overlay, 'seeked');
      await overlay.play();
    }
    if (mode === 'hidden') {
      video.style.objectPosition = 'left ' + (video.offsetWidth + 1) + 'px top 0px';
      video.style.overflow = 'clip';
    }
    video.currentTime = start - .65;
    await event(video, 'seeked');
    if (trackMode) {
      stream = video.captureStream();
      const [input] = stream.getVideoTracks();
      tests.settings = { fps: input.getSettings().frameRate, width: input.getSettings().width, height: input.getSettings().height };
      const processor = new MediaStreamTrackProcessor({ track: input, maxBufferSize: 8 });
      if (mode === 'worker') {
        const text = 'onmessage=({data})=>(' + readTrack + ')(data,' + identify + ',row=>postMessage(row)).catch(e=>postMessage({error:String(e)}))';
        const url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
        worker = new Worker(url);
        URL.revokeObjectURL(url);
        worker.onmessage = ({ data }) => data.error ? errors.push(data.error) : track.push(data);
        worker.onerror = e => errors.push(e.message || 'Worker blocked');
        worker.postMessage(processor.readable, [processor.readable]);
      } else reader = readTrack(processor.readable, identify, row => track.push(row)).catch(e => errors.push(String(e)));
    }
    const begin = origin + performance.now();
    const done = new Promise((resolve, reject) => {
      function sample(now, m) {
        if (m.mediaTime >= start + seconds + .25) { resolve(); return; }
        ticket = video.requestVideoFrameCallback(sample);
        if (!before && m.mediaTime + .00001 >= start) before = video.getVideoPlaybackQuality();
        if (!after && m.mediaTime + .00001 >= start + seconds) after = video.getVideoPlaybackQuality();
        const row = { now: origin + now, submitted: origin + m.presentationTime, ordinal: m.presentedFrames,
          pts: m.mediaTime, expected: Math.round(m.mediaTime * fps) };
        source.push(row);
        try {
          const frame = new VideoFrame(video, { timestamp: Math.round(m.mediaTime * 1e6) });
          const buffer = pixels.pop() ?? new Uint8Array(4096);
          const work = identify(frame, buffer).then(data => Object.assign(row, data)).catch(reject)
            .finally(() => { pixels.push(buffer); pending.delete(work); });
          pending.add(work);
        } catch (error) { reject(error); }
      }
      ticket = video.requestVideoFrameCallback(sample);
    });
    await video.play();
    if (busy) {
      const load = () => {
        const at = performance.now();
        while (performance.now() < at + 75) {}
        tasks.push([origin + at, performance.now() - at]);
        timer = setTimeout(load, 125);
      };
      timer = setTimeout(load, 110);
    }
    try { await done; } finally {
      clearTimeout(timer);
      video.cancelVideoFrameCallback(ticket);
      video.pause();
      overlay.pause();
      overlay.remove();
      video.removeAttribute('style');
      stream?.getTracks().forEach(t => t.stop());
    }
    await Promise.all(pending);
    await sleep(100);
    if (reader) await Promise.race([reader, sleep(200)]);
    worker?.terminate();
    if (errors.length) throw Error(errors[0]);
    return { mode, busy, callbacks: source.filter(r => r.expected >= start * fps && r.expected < (start + seconds) * fps).length,
      dropped: after.droppedVideoFrames - before.droppedVideoFrames,
      uniqueVideo: count(source), uniqueTrack: count(track),
      readDuring: windowRows(track).filter(row => tasks.some(([at, d]) => row.at >= at && row.at < at + d)).length,
      rows: { source, track, tasks, longTasks: longTasks.filter(([at]) => at >= begin) } };
  }
  if (!strict) {
    // A transferred readable and a transferred track are different browser capabilities.
    const stream = video.captureStream();
    const [input] = stream.getVideoTracks();
    const url = URL.createObjectURL(new Blob(['postMessage(typeof MediaStreamTrackProcessor);onmessage=e=>postMessage(e.data.kind)'], { type: 'text/javascript' }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    try {
      tests.workerProcessor = (await event(worker, 'message')).data;
      worker.postMessage(input, [input]);
      tests.trackTransfer = (await Promise.race([event(worker, 'message'), sleep(1000)]))?.data ?? 'timeout';
    } catch (error) { tests.trackTransfer = String(error); }
    finally { worker.terminate(); stream.getTracks().forEach(track => track.stop()); }
  }
  const runs = suite === 'visibility' ? ['visible','overlay','hidden','hidden','overlay','visible'] :
    strict ? ['visible','reader','reader','visible'] : ['reader','worker','worker','reader'];
  if (suite !== 'visibility') {
    result.runs.push(await measure(strict ? 'reader' : 'worker', false));
    persist();
  }
  for (const mode of runs) { result.runs.push(await measure(mode, true)); persist(); }
  observer.disconnect();
  result.done = true;
  persist();
}

const [file, folder, fps, suite = 'track'] = process.argv.slice(2);
assert.ok(file && folder && [30, 60].includes(+fps) && ['track', 'visibility'].includes(suite));
const config = { fps: +fps, suite, start: 1, seconds: 4 };
await localChrome({ file, folder, config, modes: suite === 'track' ? ['strict', 'ordinary'] : ['strict'],
  onRun({ rows, ...metrics }) { console.log(JSON.stringify(metrics)); },
  async setup({ extension, origin }) {
    await writeFile(join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Source probe', version: '1',
      content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['probe.js'], world: 'ISOLATED' }] }));
    await writeFile(join(extension, 'probe.js'), 'if(location.origin === ' + JSON.stringify(origin) + ') (' + probe + ')(' +
      JSON.stringify(config) + ',' + identify + ',' + readTrack + ').catch(error=>document.documentElement.dataset.failure=String(error.stack || error))');
  }
});
