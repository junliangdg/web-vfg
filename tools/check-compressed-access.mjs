// Two loopback origins, static MV3 scripts, no external pages or production permissions.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localChrome } from './local-readback-chrome.mjs';

// Stand-in for a page-owned MSE player. All bytes are anonymous local test fixtures.
function player() {
  const video = document.querySelector('video');
  const root = document.documentElement.dataset;
  const event = (target, name) => new Promise((resolve, reject) => {
    target.addEventListener(name, resolve, { once: true });
    target.addEventListener('error', () => reject(Error('MSE ' + name)), { once: true });
  });
  async function start({ movie, audio, sizes }) {
    const source = new MediaSource();
    video.src = URL.createObjectURL(source);
    await event(source, 'sourceopen');
    const v = source.addSourceBuffer('video/mp4; codecs="avc1.42c020"');
    const a = source.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
    let offset = 0;
    for (const size of sizes) {
      v.appendBuffer(new Uint8Array(movie, offset, size));
      await event(v, 'updateend');
      offset += size;
    }
    a.appendBuffer(audio);
    await event(a, 'updateend');
    source.endOfStream();
    root.appends = String(sizes.length + 1);
  }
  window.addEventListener('message', e => {
    if (e.source !== window || e.origin !== location.origin || !e.data?.movie) return;
    start(e.data).catch(e => root.failure = String(e.stack || e));
  });
  root.playerReady = 'yes';
}

// A fixed test URL supplied by the harness. Never take a fetch target from the page.
function background(origin, path, length) {
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.origin !== origin || !['prefetch', 'decode'].includes(message)) return;
    (async () => {
      const stamp = () => performance.timeOrigin + performance.now();
      const start = stamp();
      const response = await fetch(origin + '/sample.mp4', { credentials: 'omit', cache: 'no-store', redirect: 'error' });
      if (message === 'decode') {
        const body = await response.arrayBuffer();
        if (body.byteLength !== length) throw Error('Unexpected fixture');
        const result = await fetch(origin + path, { method: 'POST', body, credentials: 'omit', redirect: 'error' });
        if (!result.ok) throw Error('Local decode failed');
        reply({ start, end: stamp(), ...await result.json() });
        return;
      }
      const reader = response.body.getReader();
      let size = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
      }
      reply({ start, end: stamp(), size });
    })().catch(error => reply({ error: String(error) }));
    return true;
  });
}

async function probe(cdn, sizes) {
  const video = document.querySelector('video');
  const root = document.documentElement.dataset;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const next = () => new Promise(resolve => video.requestVideoFrameCallback((now, m) => resolve(m.mediaTime)));
  const options = { credentials: 'omit', redirect: 'error' };
  const request = async url => {
    try {
      const response = await fetch(url, { ...options, headers: { Range: 'bytes=0-' + (sizes[0] - 1) } });
      return [response.status, (await response.arrayBuffer()).byteLength, response.headers.get('Content-Range')];
    } catch (error) { return error.name; }
  };
  const tests = { same: await request('/sample.mp4'), cors: await request(cdn + '/allow'),
    denied: await request(cdn + '/deny'), redirected: await request(cdn + '/redirect') };
  let observed = 0;
  const original = SourceBuffer.prototype.appendBuffer;
  SourceBuffer.prototype.appendBuffer = function(...args) { observed++; return original.apply(this, args); };
  const movie = await (await fetch('/sample.mp4', options)).arrayBuffer();
  const audio = await (await fetch(cdn + '/audio', options)).arrayBuffer();
  while (!root.playerReady) await sleep(5);
  window.postMessage({ movie, audio, sizes }, location.origin, [movie, audio]);
  while (!root.appends && !root.failure) await sleep(5);
  SourceBuffer.prototype.appendBuffer = original;
  if (root.failure) return;
  tests.appends = Number(root.appends);
  tests.isolatedObserved = observed;
  await video.play();
  await next();
  tests.blob = video.currentSrc.startsWith('blob:');
  tests.refetch = await request(video.currentSrc);
  try { tests.plainFetch = (await fetch(video.currentSrc, options)).status; }
  catch (error) { tests.plainFetch = error.name; }
  // Check if the extension worker can actually read bytes while this document is busy.
  await chrome.runtime.sendMessage('prefetch');
  tests.prefetch = [];
  for (let i = 0; i < 2; ++i) {
    const pending = chrome.runtime.sendMessage('prefetch');
    const begin = performance.timeOrigin + performance.now();
    while (performance.timeOrigin + performance.now() < begin + 150) {}
    const finish = performance.timeOrigin + performance.now();
    const { start, end, size, error } = await pending;
    if (error) throw Error(error);
    tests.prefetch.push({ size, duration: +(end - start).toFixed(2), during: start >= begin && end < finish });
  }
  const runs = [];
  const decode = chrome.runtime.sendMessage('decode');
  const busy = performance.timeOrigin + performance.now();
  while (performance.timeOrigin + performance.now() < busy + 1000) {}
  const released = performance.timeOrigin + performance.now();
  const native = await decode;
  if (native.error) throw Error(native.error);
  tests.decode = { frames: native.frames, firstMs: native.first - busy, lastMs: native.last - busy,
    during: native.first >= busy && native.last < released };
  for (const target of [1.371, 4.371, 1.371]) {
    const begin = performance.now();
    video.currentTime = target;
    await new Promise(resolve => video.addEventListener('seeked', resolve, { once: true }));
    const pts = await next();
    const seekMs = performance.now() - begin;
    const media = video.currentTime, wall = performance.now();
    // Exercise a short extrapolation, then a deliberately stale 1x anchor while paused.
    while (performance.now() - wall < 75) {}
    await sleep(0);
    const error = (anchor, time) => Math.round(1000 * (anchor - video.currentTime) + performance.now() - time);
    const playingError = error(media, wall);
    video.pause();
    const paused = video.currentTime, at = performance.now();
    await sleep(150);
    const pausedError = error(paused, at);
    runs.push({ target, pts, seekMs: +seekMs.toFixed(1), playingError, pausedError });
    await video.play();
    await next();
  }
  video.pause();
  tests.audioDecoded = video.webkitAudioDecodedByteCount;
  URL.revokeObjectURL(video.currentSrc);
  root.result = JSON.stringify({ done: true, tests, runs });
}

const [dir, folder, ffmpeg = 'build/sdk-cache/ffmpeg/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe'] = process.argv.slice(2);
assert.ok(dir && folder, 'Pass the decoder report directory and a new output directory');
const file = join(dir, '60.mp4');
const { sizes, initBytes } = JSON.parse(await readFile(join(dir, '60.json'), 'utf8'));
const movie = await readFile(file);
const prefix = movie.subarray(0, initBytes);
const audio = await readFile(join(dir, 'clock.mp4'));
const path = '/' + randomUUID();
// Test-only bridge. Accept exactly one copy of the known fixture. No arbitrary URLs,
// untrusted media or decoder arguments cross the extension boundary.
let used = false;
async function receive(req, res) {
  if (used || req.method !== 'POST' || Number(req.headers['content-length']) !== movie.length) {
    res.writeHead(400); res.end(); return;
  }
  used = true;
  let offset = 0;
  for await (const chunk of req) {
    assert.ok(chunk.equals(movie.subarray(offset, offset + chunk.length)));
    offset += chunk.length;
  }
  assert.equal(offset, movie.length);
  const child = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', '-protocol_whitelist', 'pipe',
    '-hwaccel', 'd3d11va', '-hwaccel_output_format', 'd3d11', '-i', 'pipe:0',
    '-vf', 'hwdownload,format=nv12,crop=320:2:0:16', '-fps_mode', 'passthrough', '-c:v', 'rawvideo',
    '-threads:v', '1', '-f', 'rawvideo', 'pipe:1'], { windowsHide: true, timeout: 10000, stdio: ['pipe','pipe','inherit'] });
  const closed = once(child, 'close');
  const chunks = [];
  let first, last, size = 0;
  child.stdout.on('data', chunk => {
    size += chunk.length;
    if (size >= 960) first ??= Date.now();
    last = Date.now();
    chunks.push(chunk);
  });
  child.stdin.on('error', () => child.kill());
  child.stdin.end(movie);
  assert.equal((await closed)[0], 0);
  const data = Buffer.concat(chunks);
  assert.equal(data.length, 420 * 960);
  for (let i = 0; i < 420; ++i) {
    let id = 0;
    for (let bit = 0; bit < 10; ++bit) if (data[i * 960 + bit * 32 + 16] > 128) id |= 1 << bit;
    assert.equal(id, i);
  }
  res.end(JSON.stringify({ first, last, frames: size / 960 }));
}
let allowed;
const cdn = createServer((req, res) => {
  if (req.url === '/redirect') { res.writeHead(302, { Location: '/allow' }); return res.end(); }
  if (req.url !== '/deny') {
    res.setHeader('Access-Control-Allow-Origin', allowed);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range');
  }
  if (req.url === '/audio') return res.end(audio);
  res.writeHead(206, { 'Content-Range': 'bytes 0-' + (initBytes - 1) + '/' + (initBytes + sizes.reduce((a,b) => a + b)) });
  res.end(prefix);
});
cdn.listen(0, '127.0.0.1');
await once(cdn, 'listening');
try {
  const other = 'http://127.0.0.1:' + cdn.address().port;
  await localChrome({ file, folder, config: { seconds: 2 }, modes: ['strict'], onRun: console.log,
    serve(req, res) {
      if (req.url !== path) return false;
      receive(req, res).catch(error => { console.error(error); res.writeHead(500); res.end(); });
      return true;
    },
    async setup({ extension, origin }) {
      allowed = origin;
      const matches = ['http://127.0.0.1/*'];
      const guard = 'if(location.origin === ' + JSON.stringify(origin) + ') ';
      await writeFile(join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Local MSE', version: '1',
        background: { service_worker: 'background.js' }, host_permissions: matches,
        content_scripts: [{ matches, js: ['player.js'], world: 'MAIN' }, { matches, js: ['probe.js'], world: 'ISOLATED' }] }));
      await writeFile(join(extension, 'background.js'), '(' + background + ')(...' + JSON.stringify([origin, path, movie.length]) + ')');
      await writeFile(join(extension, 'player.js'), guard + '(' + player + ')()');
      await writeFile(join(extension, 'probe.js'), guard + '(' + probe + ')(' + JSON.stringify(other) + ',' +
        JSON.stringify([initBytes, ...sizes]) + ').catch(e=>document.documentElement.dataset.failure=String(e.stack || e))');
    }
  });
} finally { cdn.close(); }
const { tests, runs } = JSON.parse(await readFile(join(folder, 'strict.json'), 'utf8'));
for (const [status, size, range] of [tests.same, tests.cors]) {
  assert.equal(status, 206);
  assert.equal(size, initBytes);
  assert.ok(range.startsWith('bytes 0-' + (initBytes - 1) + '/'));
}
assert.equal(tests.appends, sizes.length + 2);
assert.equal(tests.denied, 'TypeError');
assert.equal(tests.redirected, 'TypeError');
assert.ok(tests.blob && tests.audioDecoded > 0);
assert.equal(tests.isolatedObserved, 0);
assert.equal(tests.refetch, 'TypeError');
assert.equal(tests.plainFetch, 'TypeError');
assert.equal(tests.decode.frames, 420);
for (const item of tests.prefetch) assert.equal(item.size, movie.length);
for (const run of runs) assert.ok(Math.abs(run.pts - run.target) < .15 && run.pausedError >= 140);
