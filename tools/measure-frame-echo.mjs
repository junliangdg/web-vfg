import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { cp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';

const [mode, dirName, sample, player = 'chrome-extension/frame-player.js'] = process.argv.slice(2);
assert.ok(dirName && /^(?:(?:upload|download|duplex)(?:-capacity)?|verify|video)$/.test(mode),
  'Usage: node tools/measure-frame-echo.mjs <upload|download|duplex|upload-capacity|download-capacity|duplex-capacity|verify|video> <new-report-dir> [sample.mp4] [frame-player.js]');
assert.ok(sample && sample !== '-' || mode !== 'video', 'Video mode requires a 4K30 BT.709 SDR input.');
const mediaFile = sample === '-' ? undefined : sample;
const dir = resolve(dirName), extension = join(dir, 'extension');
const host = resolve('build/native-player/Release/webvfg-frame-echo.exe');
const packetBytes = 3840 * 2160 * 1.5 + 12;
const fragmentBytes = Number(process.env.WEBVFG_ECHO_FRAGMENT_BYTES ?? 0);
assert.ok(Number.isSafeInteger(fragmentBytes) && (fragmentBytes === 0 || fragmentBytes >= 4096), 'Invalid echo fragment size');
const sendBuffer = Number(process.env.WEBVFG_ECHO_SEND_BUFFER ?? -1);
const receiveBuffer = Number(process.env.WEBVFG_ECHO_RECEIVE_BUFFER ?? 4 * 1024 * 1024);
assert.ok([sendBuffer, receiveBuffer].every(size => Number.isInteger(size) && size >= -1 && size <= 64 * 1024 * 1024), 'Invalid socket buffer');
const trace = process.env.WEBVFG_ECHO_TRACE === '1';
const workerProbe = process.env.WEBVFG_ECHO_WORKER_PROBE === '1';
const messageBytes = Number(process.env.WEBVFG_ECHO_MESSAGE_BYTES ?? 0);
assert.ok(Number.isInteger(messageBytes) && (messageBytes === 0 || messageBytes >= 128 * 1024 && messageBytes < packetBytes),
  'Invalid echo message size');
const mediaStart = 5, mediaEnd = 17;
const presentationDelay = Number(process.env.WEBVFG_ECHO_PRESENT_DELAY_MS ?? 125);
assert.ok(Number.isInteger(presentationDelay) && presentationDelay >= 0 && presentationDelay <= 200, 'Invalid presentation delay');
const csp = "default-src 'none'; script-src 'self'; media-src 'self' blob:; worker-src 'none'; frame-src 'none'; connect-src 'none'";
const digest = source => createHash('sha256').update(source).digest('hex');
await mkdir(dir);
await mkdir(extension);
const source = (await readFile(player, 'utf8')).replaceAll('\r\n', '\n');
await cp('chrome-extension/i18n.js', join(extension, 'i18n.js'));
await cp('chrome-extension/_locales', join(extension, '_locales'), { recursive: true });
await writeFile(join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Web VFG frame echo benchmark',
  default_locale: 'en', version: '1.0', host_permissions: ['ws://127.0.0.1/*'],
  ...(workerProbe && { web_accessible_resources: [{ resources: ['probe.html', 'probe-worker.js'], matches: ['http://127.0.0.1/*'] }] }),
  content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['i18n.js', 'frame-player.js'], world: 'ISOLATED' }] }));
if (workerProbe) {
  await writeFile(join(extension, 'probe.html'), '<!doctype html><title>Extension Worker probe</title><script src="probe.js"></script>');
  await writeFile(join(extension, 'probe.js'), `const worker = new Worker('probe-worker.js');
worker.onmessage = ({ data }) => { document.documentElement.dataset.worker = data; };
window.addEventListener('message', event => {
  if (event.source !== parent || !event.origin.startsWith('http://127.0.0.1:') || !(event.data instanceof VideoFrame)) return;
  const frame = event.data;
  worker.addEventListener('message', ({ data }) => parent.postMessage({ workerFrame: data }, event.origin), { once: true });
  worker.postMessage(frame, [frame]);
});`);
  await writeFile(join(extension, 'probe-worker.js'), `postMessage(self.constructor.name);
self.onmessage = ({ data: frame }) => { postMessage(frame.timestamp); frame.close(); };`);
}

const size = mediaFile && (await stat(mediaFile)).size;
const server = createServer((req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': csp });
    return res.end(`<!doctype html><title>4K frame echo</title><script src="/csp.js" defer></script>${
      mediaFile ? '<video width="960" height="540" muted playsinline src="/sample.mp4"></video>' : ''}`);
  }
  if (req.url === '/csp.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript' });
    return res.end(`const failures = new Set();
document.addEventListener('securitypolicyviolation', event => {
  failures.add(event.effectiveDirective);
  document.documentElement.dataset.csp = [...failures].sort().join(',');
});
try { new Worker('/forbidden'); } catch {}
new WebSocket('ws://' + location.host + '/forbidden').onerror = () => {};
const frame = document.createElement('iframe');
frame.src = '/forbidden';
document.body.append(frame);`);
  }
  if (req.url !== '/sample.mp4' || !size) return res.writeHead(404).end();
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  const start = range ? +range[1] : 0, end = range?.[2] ? Math.min(+range[2], size - 1) : size - 1;
  if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
  res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
    ...(range && { 'Content-Range': `bytes ${start}-${end}/${size}` }) });
  const stream = createReadStream(mediaFile, { start, end });
  stream.on('error', error => res.destroy(error));
  res.on('close', () => stream.destroy());
  stream.pipe(res);
});

function rawOutput(element, onFrame, onError, onCreditReleased, presentationDelay) {
  // This runs only in the benchmark copy of the content script.
  const generator = new MediaStreamTrackGenerator({ kind: 'video' });
  const writer = generator.writable.getWriter();
  const waiting = [], timestamps = new Map();
  const output = window.echoVideo;
  let callback, dueTimer, disposed = false, writing = false;
  function present(now, metadata) {
    callback = element.requestVideoFrameCallback(present);
    const tick = Math.round(metadata.mediaTime * 90000);
    const entry = timestamps.get(tick);
    if (!entry) return;
    for (const time of timestamps.keys()) {
      if (time > tick) break;
      timestamps.delete(time);
    }
    output.presentations.push({ pts: entry.pts, at: now, latencyMs: metadata.expectedDisplayTime - entry.capturedAt });
    onFrame(now, metadata, entry);
  }
  function pump() {
    if (writing || disposed || dueTimer !== undefined || !waiting.length) return;
    const delay = waiting[0].entry.capturedAt + presentationDelay - performance.now();
    if (presentationDelay && delay > 1) {
      dueTimer = setTimeout(() => { dueTimer = undefined; pump(); }, delay);
      return;
    }
    const { bytes, entry, format } = waiting.shift();
    writing = true;
    const started = performance.now();
    try {
      const frame = new VideoFrame(bytes, { format, codedWidth: 3840, codedHeight: 2160, timestamp: Math.round(entry.pts * 1000),
        colorSpace: format === 'RGBA' ? { matrix: 'rgb', fullRange: true, primaries: 'bt709', transfer: 'iec61966-2-1' } :
          { matrix: 'bt709', fullRange: false, primaries: 'bt709', transfer: 'bt709' }, transfer: [bytes.buffer] });
      output.transferred += Number(bytes.byteLength === 0);
      const write = writer.write(frame);
      write.then(() => {
        output.consumed.push({ pts: entry.pts, writeMs: performance.now() - started });
      }).catch(error => { if (!disposed) onError(error); }).finally(() => {
        frame.close();
        writing = false;
        if (!disposed) {
          pump();
          onCreditReleased();
        }
      });
    } catch (error) {
      onError(error);
    }
  }
  element.muted = true;
  element.srcObject = new MediaStream([generator]);
  element.play().catch(error => { if (!disposed) onError(error); });
  callback = element.requestVideoFrameCallback(present);
  return {
    get pendingFragments() { return waiting.length + Number(writing); },
    append(data, entry, format) {
      const bytes = new Uint8Array(data, 12);
      timestamps.set(entry.tick, entry);
      while (timestamps.size > 180) timestamps.delete(timestamps.keys().next().value);
      waiting.push({ bytes, entry, format });
      output.peak = Math.max(output.peak, this.pendingFragments);
      pump();
    },
    reset() {
      clearTimeout(dueTimer);
      dueTimer = undefined;
      waiting.length = 0;
      timestamps.clear();
    },
    dispose() {
      disposed = true;
      this.reset();
      element.cancelVideoFrameCallback(callback);
      element.srcObject = null;
      generator.stop();
      writer.abort().catch(() => {});
    },
  };
}

function assembleEcho(data, limit, state) {
  if (!state.bytes) {
    if (data.byteLength < 12) throw Error('Incomplete echo header');
    const flags = new DataView(data).getUint32(0, true);
    // Synthetic download-only payloads carry no input header.
    const pixels = flags === 0xa5a5a5a5 || flags & 10 ? 1.5 : 4;
    state.bytes = new Uint8Array(12 + 3840 * 2160 * pixels);
    state.offset = 0;
  }
  const size = Math.min(limit, state.bytes.length - state.offset);
  if (data.byteLength !== size) throw Error('Unexpected echo message size');
  state.bytes.set(new Uint8Array(data), state.offset);
  state.offset += size;
  if (state.offset !== state.bytes.length) return;
  const packet = state.bytes.buffer;
  state.bytes = undefined;
  return packet;
}

function synthetic(frameStream, spec, mode, packetBytes) {
  const stream = frameStream(spec);
  const receiveOnly = mode.startsWith('download'), capacity = mode.endsWith('capacity'), verify = mode === 'verify';
  const sendOnly = mode.startsWith('upload');
  const fps = 30, duration = 8;
  const packet = new ArrayBuffer(packetBytes), header = new DataView(packet), bytes = new Uint8Array(packet);
  bytes.fill(0xa5);
  header.setUint32(0, 2, true);
  const pending = [], admissions = [], received = [], sends = [];
  let sent = 0, accepted = 0, started, creditsPeak = 0, socketPeak = 0, timer, scheduled = 0, missed = 0, done = false;
  function fail(error) {
    clearTimeout(timer);
    stream.close();
    document.documentElement.dataset.echoError = String(error);
  }
  function finish() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    stream.close();
    document.documentElement.dataset.echoResult = JSON.stringify({ sent, sends, accepted, admissions, received, started,
      creditsPeak, socketPeak, missed });
  }
  function send() {
    const index = sent++;
    const at = performance.now();
    header.setFloat64(4, index / fps, true);
    if (verify) for (let offset = 12; offset < bytes.length; offset++) bytes[offset] = (offset + index) & 0xff;
    if (!sendOnly) pending.push({ index, at });
    stream.send(packet);
    sends.push(at);
    creditsPeak = Math.max(creditsPeak, pending.length);
    socketPeak = Math.max(socketPeak, stream.bufferedAmount);
  }
  function pump() {
    if (done || receiveOnly) return;
    const elapsed = performance.now() - started;
    if (elapsed >= (duration + 2) * 1000 || (verify && sent === 4)) {
      if (!pending.length && accepted === sent) finish();
      return;
    }
    const room = () => pending.length < 8 && sent - accepted < 4 && stream.bufferedAmount <= 3840 * 2160 * 4;
    if (capacity || verify) {
      while (room() && (!verify || sent < 4)) send();
      return;
    }
    if (Math.floor(elapsed * fps / 1000) >= scheduled) {
      const next = Math.floor(elapsed * fps / 1000) + 1;
      missed += next - scheduled - 1;
      scheduled = next;
      if (room()) send();
      else missed++;
    }
    clearTimeout(timer);
    timer = setTimeout(pump, Math.max(1, started + scheduled * 1000 / fps - performance.now()));
  }
  stream.onmessage = ({ data }) => {
    try {
      if (typeof data === 'string') {
        const message = JSON.parse(data);
        if (message.benchmarkEcho) {
          started = performance.now();
          pump();
        } else {
          if (Math.round(message.accepted * fps) !== accepted++) throw Error('ACK out of order');
          admissions.push(message.hostReceivedAt);
          if (started !== undefined && (capacity || verify || sendOnly || sent === received.length)) pump();
        }
        return;
      }
      if (sendOnly) throw Error('Unexpected downlink payload in upload mode');
      const at = performance.now();
      const echoed = new Uint8Array(data);
      const sentFrame = receiveOnly ? undefined : pending.shift();
      if (!receiveOnly && !sentFrame) throw Error('Unexpected echoed frame');
      if (echoed.length !== packetBytes) throw Error('Invalid echoed payload size');
      if (sentFrame) {
        const prefix = new DataView(data);
        if (prefix.getUint32(0, true) !== 2 || prefix.getFloat64(4, true) !== sentFrame.index / fps)
          throw Error('Echo out of order or header changed');
      }
      if (verify) {
        for (let offset = 12; offset < echoed.length; offset++) {
          if (echoed[offset] !== ((offset + sentFrame.index) & 0xff)) throw Error('Echoed byte changed at offset ' + offset);
        }
      } else if (echoed[12] !== 0xa5 || echoed[echoed.length - 1] !== 0xa5) throw Error('Invalid echoed payload');
      received.push({ at, latencyMs: sentFrame && at - sentFrame.at });
      if (receiveOnly && at - started >= (duration + 2) * 1000) finish();
      else if (started !== undefined) pump();
    } catch (error) { fail(error); }
  };
  stream.onopen = () => stream.send(JSON.stringify({ type: 'configure', width: 3840, height: 2160, generation: 1, mode }));
  stream.onerror = fail;
  stream.connect().catch(fail);
}

async function videoBenchmark(spec, mediaEnd) {
  const video = document.querySelector('video');
  const output = window.echoVideo = { receives: [], accepted: [], consumed: [], presentations: [], transferred: 0, peak: 0 };
  await video.play();
  const limits = { longSide: 3840, shortSide: 2160, frameRate: 45 };
  sourceCadence(video);
  while (sourceEligibility(video, limits).waiting) await new Promise(resolve => setTimeout(resolve, 25));
  if (video.videoWidth !== 3840 || video.videoHeight !== 2160 || sourceEligibility(video, limits).reason) throw Error('Invalid source');
  const session = start(video, spec);
  await session.connect();
  const enhanced = document.querySelector('[data-web-vfg]');
  enhanced.dispatchEvent(new Event('webvfg-profile'));
  function progress() {
    if (!enhanced.isConnected) throw Error(document.documentElement.dataset.webVfgLastStatus);
    if (video.currentTime < mediaEnd + .4) return;
    session.stop();
    clearInterval(timer);
    const quality = video.getVideoPlaybackQuality();
    document.documentElement.dataset.echoResult = JSON.stringify({ ...output,
      report: JSON.parse(document.documentElement.dataset.webVfgLastReport), duration: video.currentTime,
      sourceQuality: { total: quality.totalVideoFrames, dropped: quality.droppedVideoFrames } });
  }
  const timer = setInterval(() => {
    try { progress(); } catch (error) {
      clearInterval(timer);
      session.stop();
      document.documentElement.dataset.echoError = String(error);
    }
  }, 100);
}

async function probePageWorkers() {
  const blob = URL.createObjectURL(new Blob(['postMessage("started")'], { type: 'text/javascript' }));
  const packaged = chrome.runtime.getURL('probe-worker.js');
  const frameTransfer = new Promise(resolve => {
    const iframe = document.createElement('iframe');
    const url = chrome.runtime.getURL('probe.html');
    iframe.hidden = true;
    iframe.src = url;
    function finish(result) {
      clearTimeout(timer);
      window.removeEventListener('message', returned);
      iframe.remove();
      resolve(result);
    }
    function returned(event) {
      if (event.source === iframe.contentWindow && event.data?.workerFrame === 101) finish(true);
    }
    const timer = setTimeout(() => finish(false), 1000);
    window.addEventListener('message', returned);
    iframe.onload = () => {
      const frame = new VideoFrame(new Uint8Array(16), { format: 'RGBA', codedWidth: 2, codedHeight: 2, timestamp: 101 });
      try { iframe.contentWindow.postMessage(frame, `chrome-extension://${chrome.runtime.id}`, [frame]); }
      catch { finish(false); } finally { frame.close(); }
    };
    document.documentElement.append(iframe);
  });
  try {
    const results = await Promise.all([blob, packaged].map(url => new Promise(resolve => {
      let worker;
      try { worker = new Worker(url); } catch (error) { return resolve({ started: false, reason: error.name }); }
      const finish = (result) => { clearTimeout(timer); worker.terminate(); resolve(result); };
      const timer = setTimeout(() => finish({ started: false, reason: 'timeout' }), 750);
      worker.onmessage = () => finish({ started: true });
      worker.onerror = () => finish({ started: false, reason: 'error event' });
    })));
    document.documentElement.dataset.workerProbe = JSON.stringify({ blob: results[0], packaged: results[1],
      extensionIframeFrameTransfer: await frameTransfer });
  } finally {
    URL.revokeObjectURL(blob);
  }
}

let echo, chrome;
try {
  await new Promise(ready => server.listen(0, '127.0.0.1', ready));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const ticket = randomBytes(24).toString('hex'), outputTicket = randomBytes(24).toString('hex');
  echo = spawn(host, [origin, ticket, outputTicket, fragmentBytes, sendBuffer, receiveBuffer, Number(trace), messageBytes].map(String),
    { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const echoClosed = once(echo, 'close');
  const echoLines = createInterface({ input: echo.stdout });
  const hostReports = [];
  echoLines.on('line', line => hostReports.push(JSON.parse(line)));
  await Promise.race([once(echoLines, 'line'), echoClosed.then(([code]) => { throw Error(`Echo Host closed (${code})`); })]);
  const spec = { direct: { ...hostReports[0], ticket, outputTicket }, sessionId: 'frame-echo',
    limits: { longSide: 3840, shortSide: 2160, frameRate: 45 } };

  function replace(text, anchor, replacement) {
    assert.ok(text.includes(anchor), 'Benchmark anchor missing: ' + anchor);
    return text.replace(anchor, replacement);
  }
  let instrumented = source;
  if (messageBytes) {
    const open = '        socket.onmessage = ({ data }) => {';
    instrumented = replace(instrumented, open, `        const partial = { offset: 0 };
${open}
          if (endpoint === output && typeof data !== 'string') {
            try {
              data = (${assembleEcho})(data, ${messageBytes}, partial);
              if (!data) return;
            } catch {
              return connectionFailed(endpoint, t('socketConnectionError'));
            }
          }`);
  }
  if (mode === 'video') {
    instrumented = replace(instrumented, '    if (!globalThis.MediaSource?.isTypeSupported(settings.mime))',
      `    if (settings.benchmarkEcho) return (${rawOutput})(element, onFrame, onError, onCreditReleased, ${presentationDelay});\n    if (!globalThis.MediaSource?.isTypeSupported(settings.mime))`);
    instrumented = replace(instrumented, '            if (input.epoch === epoch) counters.accepted++;',
      `            window.echoVideo.accepted.push({ pts: input.pts, bytes: input.inputPayloadBytes,
              latencyMs: configuration.hostReceivedAt - input.socketAt });
            if (input.epoch === epoch) counters.accepted++;`);
    instrumented = replace(instrumented, '      const expected = input.previous ? 2 : 1;', `      if (settings?.benchmarkEcho) {
        if (Math.abs(new DataView(data).getFloat64(4, true) * 1000 - input.pts) > .001) return stop('Echo out of order');
        pending.shift();
        if (input.epoch !== epoch || configuring || !output) return drainCapture();
        const arrived = performance.now();
        const flags = new DataView(data).getUint32(0, true);
        const format = flags & 2 ? 'NV12' : flags & 8 ? 'I420' : 'RGBA';
        const expectedBytes = ${packetBytes} + (format === 'RGBA' ? 3840 * 2160 * 2.5 : 0);
        if (data.byteLength !== expectedBytes) return stop('Echo size mismatch');
        window.echoVideo.receives.push({ pts: input.pts, latencyMs: arrived - input.now, bytes: data.byteLength - 12,
          socketAt, sentAt: input.socketAt, receivedAt: arrived + performance.timeOrigin });
        counters.received++;
        output.append(data, { pts: input.pts, tick: Math.round(input.pts * 90), epoch, capturedAt: input.now,
          copyMs: input.copyMs, display: input.display, rtt: arrived - input.now }, format);
        return drainCapture();
      }
      const expected = input.previous ? 2 : 1;`);
  }
  const run = mode === 'video' ? `void (${videoBenchmark})(${JSON.stringify(spec)}, ${mediaEnd}).catch(error => {
    document.documentElement.dataset.echoError = String(error);
  });` : `(${synthetic})(frameStream, ${JSON.stringify(spec)}, ${JSON.stringify(mode)}, ${packetBytes});`;
  const messageListener = '  chrome.runtime.onMessage.addListener';
  await writeFile(join(extension, 'frame-player.js'), replace(instrumented, messageListener,
    `${workerProbe ? `void (${probePageWorkers})();\n` : ''}${run}\n${messageListener}`));

  chrome = spawn(process.env.WEBVFG_CHROME ?? join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'), [
    ...(process.env.WEBVFG_ECHO_HEADED === '1' ? [] : ['--headless=new']), '--no-first-run', '--autoplay-policy=no-user-gesture-required',
    ...(trace ? [`--log-net-log=${join(dir, 'chrome-netlog.json')}`] : []),
    '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--disable_vp_super_resolution', '--disable_vp_auto_hdr',
    `--user-data-dir=${join(dir, 'profile')}`, '--window-size=1280,800', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const chromeClosed = once(chrome, 'close');
  await once(chrome, 'spawn');
  chrome.stdio[3].on('error', () => {});
  chrome.stdio[4].setEncoding('utf8');
  const calls = new Map();
  const media = {};
  let id = 0, buffer = '';
  chrome.stdio[4].on('data', data => {
    buffer += data;
    for (let split; (split = buffer.indexOf('\0')) !== -1;) {
      const message = JSON.parse(buffer.slice(0, split));
      buffer = buffer.slice(split + 1);
      calls.get(message.id)?.(message);
      if (message.method === 'Media.playerPropertiesChanged') {
        const properties = media[message.params.playerId] ??= {};
        for (const { name, value } of message.params.properties) properties[name] = value;
      }
    }
  });
  const command = (method, params = {}, sessionId) => new Promise((done, reject) => {
    const current = ++id;
    const timer = setTimeout(() => { calls.delete(current); reject(Error(method + ' timed out')); }, 7000);
    calls.set(current, message => {
      calls.delete(current);
      clearTimeout(timer);
      if (message.error) reject(Error(`${method}: ${message.error.message}`));
      else done(message.result);
    });
    chrome.stdio[3].write(JSON.stringify({ id: current, method, params, sessionId }) + '\0');
  });
  const version = await command('Browser.getVersion');
  const { id: extensionId } = await command('Extensions.loadUnpacked', { path: extension });
  let extensionWorker;
  if (workerProbe) {
    const probe = await command('Target.createTarget', { url: `chrome-extension://${extensionId}/probe.html` });
    const context = await command('Target.attachToTarget', { targetId: probe.targetId, flatten: true });
    for (let attempt = 0; attempt < 12 && !extensionWorker; attempt++) {
      const { result } = await command('Runtime.evaluate', { expression: 'document.documentElement?.dataset.worker' }, context.sessionId);
      extensionWorker = result.value;
      if (!extensionWorker) await wait(125);
    }
    await command('Target.closeTarget', { targetId: probe.targetId });
  }
  await command('Browser.setPermission', { origin, permission: { name: 'loopback-network' }, setting: 'granted' });
  const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
  await command('Media.enable', {}, sessionId);
  const navigation = await command('Page.navigate', { url: origin }, sessionId);
  assert.ok(!navigation.errorText, navigation.errorText);
  const deadline = Date.now() + 35000;
  let page;
  do {
    const result = await command('Runtime.evaluate', { expression: `({ ...document.documentElement?.dataset,
      visible: document.visibilityState, timeOrigin: performance.timeOrigin, crossOriginIsolated })`, returnByValue: true }, sessionId);
    page = result.result.value;
    if (page?.echoError) throw Error(page.echoError);
    if (page?.echoResult && page.csp === 'connect-src,frame-src,worker-src' && (!workerProbe || page.workerProbe)) break;
    await wait(250);
  } while (Date.now() < deadline);
  assert.equal(page?.csp, 'connect-src,frame-src,worker-src');
  assert.ok(page?.echoResult, 'Chrome frame echo timed out');
  assert.equal(page.visible, 'visible');
  await command('Browser.close');
  await chromeClosed;
  const [exit] = await Promise.race([echoClosed, wait(3000, [undefined], { ref: false })]);
  assert.equal(exit, 0, 'Echo Host did not stop cleanly');

  const result = JSON.parse(page.echoResult);
  const percentile = (values, percent = .95) => {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    return sorted[Math.ceil(sorted.length * percent) - 1];
  };
  let summary;
  if (mode === 'video') {
    const inWindow = row => row.pts >= mediaStart * 1000 - .01 && row.pts < mediaEnd * 1000 - .01;
    const rows = series => series.filter(inWindow);
    const capture = rows(result.report.profile.capture), acknowledgements = rows(result.accepted);
    const received = rows(result.receives), consumed = rows(result.consumed), presented = rows(result.presentations);
    const seconds = mediaEnd - mediaStart;
    const gaps = presented.slice(1).map((row, index) => row.at - presented[index].at);
    const perSourceSecond = Array(seconds).fill(0);
    for (const row of presented) perSourceSecond[Math.floor((row.pts + .01) / 1000) - mediaStart]++;
    assert.ok(Math.abs(result.report.nominalSourceFps - 30) < .3, 'Expected a 30 FPS source');
    assert.ok(received.length && presented.length, 'No raw video frames presented');
    summary = { mediaStart, mediaEnd, sentFps: capture.length / seconds, acceptedFps: acknowledgements.length / seconds,
      receivedFps: received.length / seconds, presentedFps: presented.length / seconds, consumedFps: consumed.length / seconds,
      uploadMBps: acknowledgements.reduce((total, row) => total + row.bytes, 0) / seconds / 1e6,
      downloadMBps: received.reduce((total, row) => total + row.bytes, 0) / seconds / 1e6,
      presentedIntervalP95Ms: percentile(gaps), presentedIntervalMaxMs: percentile(gaps, 1), perSourceSecond,
      readbackP95Ms: percentile(capture.map(row => row.copyMs + (row.packMs ?? 0))),
      copyCallP95Ms: percentile(capture.map(row => row.copyCallMs)), packP95Ms: percentile(capture.map(row => row.packMs)),
      sendP95Ms: percentile(capture.map(row => row.portSendMs)), uploadP95Ms: percentile(acknowledgements.map(row => row.latencyMs)),
      receiveP95Ms: percentile(received.map(row => row.latencyMs)), presentP95Ms: percentile(presented.map(row => row.latencyMs)),
      writeP95Ms: percentile(consumed.map(row => row.writeMs)),
      formats: [...new Set(capture.map(row => row.format))], transferred: result.transferred, consumerPeak: result.peak,
      counters: result.report.counters };
  } else if (mode === 'verify') {
    assert.equal(result.received.length, 4);
    assert.equal(result.accepted, 4);
    summary = { byteVerifiedFrames: 4 };
  } else {
    const start = result.started + 1500, end = start + 8000;
    const received = result.received.filter(row => row.at >= start && row.at < end);
    const tracksUpload = !mode.startsWith('download'), tracksDownload = !mode.startsWith('upload');
    if (tracksDownload) assert.ok(received.length);
    if (tracksUpload) assert.equal(result.sent, result.accepted);
    const up = result.admissions.filter(at => at >= page.timeOrigin + start && at < page.timeOrigin + end);
    if (tracksUpload) assert.ok(up.length);
    summary = { ...(tracksDownload && { frames: received.length, fps: received.length / 8, MBps: received.length / 8 * (packetBytes - 12) / 1e6 }),
      ...(tracksUpload && { uploadFps: up.length / 8, uploadMBps: up.length / 8 * (packetBytes - 12) / 1e6 }),
      echoP95Ms: percentile(received.map(row => row.latencyMs)), creditPeak: result.creditsPeak, socketPeak: result.socketPeak,
      missed: result.missed };
  }
  const hostReport = hostReports[1];
  const workers = workerProbe ? { isolatedDocument: JSON.parse(page.workerProbe), extensionPage: extensionWorker } : undefined;
  await writeFile(join(dir, 'report.json'), JSON.stringify({ mode, sample: mediaFile, playerSha256: digest(source), version, csp,
    fragmentBytes, messageBytes, sendBuffer, receiveBuffer, presentationDelay,
    headed: process.env.WEBVFG_ECHO_HEADED === '1', crossOriginIsolated: page.crossOriginIsolated,
    timeOrigin: page.timeOrigin, ports: hostReports[0], media, workers, host: hostReport, summary, result }, null, 2));
  const { frames, ...hostSummary } = hostReport;
  console.log(JSON.stringify({ summary, host: hostSummary, workers }, null, 2));
} finally {
  chrome?.kill();
  echo?.kill();
  server.closeAllConnections();
  server.close();
}
