// Historical MSE experiment. Read its original player without shipping it.
import { execFileSync } from 'node:child_process';
const historical = execFileSync('git', ['show', '264b902:chrome-extension/frame-player.js'], { encoding: 'utf8' });
// Reproduce the recorded arrival schedule with the historical MSE player and a muted
// source with an audio track. No live Host. All input is local and preloaded before each run.
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localChrome } from './local-readback-chrome.mjs';

async function replay(fps, schedules) {
  const video = document.querySelector('video');
  const tests = { hevc: MediaSource.isTypeSupported(schedules[0].mime) };
  const result = { tests, runs: [] };
  const persist = () => { document.documentElement.dataset.result = JSON.stringify(result); };
  if (!tests.hevc) { result.done = true; persist(); return; }
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const quantiles = values => {
    const sorted = values.sort((a,b) => a-b);
    return [.5,.95,.99].map(p => +sorted[Math.ceil(p * values.length) - 1].toFixed(1));
  };
  for (const run of schedules) {
    const { index, lead } = run;
    const { groups, summary, init, mime } = run;
    const bytes = await (await fetch('/record/' + index)).arrayBuffer();
    const output = document.createElement('video');
    output.width = 640;
    output.height = 360;
    output.style.cssText = 'position:absolute;left:8px;top:8px';
    document.body.append(output);
    const samples = [];
    let failure, completed = 0, peak = 0;
    const mse = mseOutput(output, { init, mime, inputWidth: 1280, inputHeight: 720 }, (now, meta, entry) => {
      if (!entry || output.paused) return;
      const skew = video.currentTime * 1000 + meta.expectedDisplayTime - performance.now() - entry.pts;
      samples.push({ pts: entry.pts, skew, ordinal: meta.presentedFrames, at: now });
    }, error => { failure = error; }, () => fps === 60 ? 'lowLatency' : undefined, () => {}, () => { completed++; });
    video.currentTime = .7;
    await new Promise(resolve => video.addEventListener('seeked', resolve, { once: true }));
    await video.play();
    while (video.currentTime < .9) await sleep(3);
    const anchor = performance.now() - (video.currentTime - 1) * 1000;
    let offset = 0;
    try {
      for (const [i, g] of groups.entries()) {
        while (performance.now() < anchor + g.page) await sleep(Math.max(1, anchor + g.page - performance.now() - 1));
        if (failure) throw failure;
        const entries = Array.from({ length: g.count }, (_, n) => ({ tick: g.tick + g.duration * n,
          pts: 1000 * (n + 1 === g.count ? g.pts : (groups[i-1].pts + g.pts) / 2) }));
        mse.append(new Uint8Array(bytes, offset, g.size), entries, g.duration / 90000);
        peak = Math.max(peak, mse.pendingFragments);
        offset += g.size;
      }
      if (offset !== bytes.byteLength) throw Error('Segment lengths disagree');
      await sleep(400);
      if (failure) throw failure;
      const steady = samples.filter(row => row.pts >= 1500 && row.pts < 4500);
      if (!steady.length) throw Error('No matched HEVC callbacks');
      const quality = mse.quality();
      const last = samples.at(-1), first = samples[0];
      result.runs.push({ independent: summary.independent, lead, completed, peak, samples,
        callbacks: samples.length, submissions: last.ordinal - first.ordinal + 1,
        dropped: quality.dropped, waits: quality.waits, audioBytes: video.webkitAudioDecodedByteCount,
        skewMs: quantiles(steady.map(row => row.skew)), absoluteMs: quantiles(steady.map(row => Math.abs(row.skew))),
        gapMs: quantiles(steady.slice(1).map((row, i) => row.at - steady[i].at)) });
      persist();
    } finally { video.pause(); mse.dispose(); output.remove(); }
  }
  result.done = true;
  persist();
}

const [dir, rate, folder, traceFile] = process.argv.slice(2);
const fps = Number(rate);
assert.ok(dir && [30,60].includes(fps) && folder);
const records = JSON.parse(await readFile(join(dir, fps + '-host.json'), 'utf8'));
assert.equal(records.length, 4);
const schedules = records.map(({ groups, summary, init, mime }, index) => ({ groups, summary, init, mime, index, lead: summary.lead ?? 0 }));
if (traceFile) {
  // Compare the same encoded bytes and processing times. Advance work on a warm
  // decoder but never deliver during the original page stalls.
  const trace = JSON.parse(await readFile(traceFile, 'utf8'));
  assert.equal(trace.config.fps, fps);
  const visible = trace.runs.filter(row => row.mode === 'visible' && row.busy);
  for (const [i, index, lead] of [[0,1,0],[1,1,75],[2,2,75],[3,2,0]]) {
    const { source, tasks } = visible[index - 1].rows;
    const base = Math.min(...source.map(row => row.at - (row.pts - 1) * 1000));
    const { groups, summary, init, mime } = records[index];
    assert.ok(summary.independent && !summary.lead);
    schedules[i] = { summary, index, lead, init, mime, groups: groups.map(group => {
      const arrival = group.reply - lead;
      const task = tasks.find(([at, ms]) => at <= base + arrival && base + arrival < at + ms);
      return { ...group, page: task ? task[0] + task[1] - base : arrival };
    }) };
  }
}
const script = historical;
const player = script.slice(script.indexOf('  const asyncHevcTargetLeadMs'), script.indexOf('  function start(video, connection)'));
assert.ok(player.includes('function mseOutput('));
await localChrome({ file: join(dir, fps + '-clock.mp4'), folder, config: { fps, seconds: 4 }, modes: ['strict'],
  serve(req, res) {
    const match = /^\/record\/([0-3])$/.exec(req.url);
    if (!match) return false;
    const stream = createReadStream(join(dir, fps + '-' + match[1] + '.m4s'));
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return true;
  },
  onRun({ samples, ...metrics }) { console.log(JSON.stringify(metrics)); },
  async setup({ extension, origin }) {
    await writeFile(join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'MSE replay', version: '1',
      content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['probe.js'], world: 'ISOLATED' }] }));
    const helpers = 'const t = key => key, LocalizedError = Error;';
    await writeFile(join(extension, 'probe.js'), 'if(location.origin === ' + JSON.stringify(origin) + ') {' + helpers +
      player + '(' + replay + ')(' + fps + ',' + JSON.stringify(schedules) +
      ').catch(e=>document.documentElement.dataset.failure=String(e.stack || e))}');
  }
});
const { tests, runs } = JSON.parse(await readFile(join(folder, 'strict.json'), 'utf8'));
if (tests.hevc) {
  assert.equal(runs.length, schedules.length);
  for (const [i, run] of runs.entries()) {
    assert.equal(run.completed, schedules[i].groups.length);
    assert.ok(run.audioBytes && run.callbacks);
  }
}
