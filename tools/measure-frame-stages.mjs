import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { channel } from 'node:diagnostics_channel';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { PerformanceObserver } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { nativeFixture } from './native-host-fixture.mjs';

const [hostFile, inputFile, output, lines, groupLimit = '360', ffmpeg] = process.argv.slice(2);
const height = Number(lines), width = height === 1440 ? 2560 : 3840;
const fps = Number(process.env.WEBVFG_REPLAY_FPS ?? 30);
assert.ok(fps === 30 || fps === 60, 'WEBVFG_REPLAY_FPS must be 30 or 60');
const period = 1000 / fps, warmup = 30, count = Number(groupLimit), total = count, frameSize = width * height * 3 / 2;
const minIntervalMs = Number(process.env.WEBVFG_REPLAY_MIN_INTERVAL_MS ?? period / 2);
assert.ok(minIntervalMs >= period / 2 && minIntervalMs <= period, 'Expected a catch-up interval of half to one frame');
assert.ok(hostFile && inputFile && output && [1440, 2160].includes(height) && Number.isSafeInteger(count) && count > warmup,
  'Usage: node tools/measure-frame-stages.mjs HOST INPUT.nv12 NEW_REPORT_DIR 1440|2160 [groups [ffmpeg-for-pixel-check]]');
const tcpModule = process.env.WEBVFG_REPLAY_TCP;
// Native masking keeps a 12 MiB send below one 60 Hz period. TCP tracing needs Undici sockets.
const wsPath = process.env.WEBVFG_REPLAY_WS;
assert.ok(!wsPath || !tcpModule, 'WEBVFG_REPLAY_WS is incompatible with Undici TCP tracing');
const UploadSocket = wsPath ? createRequire(import.meta.url)(resolve(wsPath)) : WebSocket;
assert.ok(!tcpModule || count % 12 === 0, 'TCP tracing needs complete batches of 12 Host records');
const input = await readFile(inputFile);
assert.ok(input.length >= frameSize && input.length % frameSize === 0);
assert.ok(input.length / frameSize <= count, 'The entire sample must be replayed');
const inputFrames = input.length / frameSize;
const directory = resolve(output);
await mkdir(directory);
const csv = join(directory, 'stages.csv');
const tcp = tcpModule && createRequire(import.meta.url)(resolve(tcpModule));
const connected = channel('undici:client:connected');
const sockets = new Map();
const remember = ({ socket }) => sockets.set(socket.remotePort, socket);
let rawReads = [];
let wireEnd, tcpStarted = false;
const nowMs = () => Number(process.hrtime.bigint()) / 1e6;
const referencePath = join(directory, 'before-encode.nv12');
const { host, closed, rpc, socket } = await nativeFixture({ WEBVFG_FRAME_STAGES: csv,
  ...(tcp && { WEBVFG_UPLINK_TRACE_SOCKET_READS: '1' }),
  WEBVFG_HEVC_REFERENCE: ffmpeg ? referencePath : '' }, resolve(hostFile));
const event = (target, name) => once(target, name, { signal: AbortSignal.timeout(20000) });
const groups = [], hostTrace = [];
const gcEvents = [];
const gcObserver = new PerformanceObserver(list => {
  for (const entry of list.getEntries()) gcEvents.push({ start: entry.startTime, ms: entry.duration, kind: entry.detail.kind });
});
gcObserver.observe({ entryTypes: ['gc'] });
const reuseInput = process.env.WEBVFG_REPLAY_REUSE_INPUT === '1';
const separateReceiver = process.env.WEBVFG_REPLAY_SEPARATE_RECEIVER === '1';
const pageCredits = process.env.WEBVFG_REPLAY_PAGE_CREDITS === '1';
const largeWindow = Boolean(tcp) && process.env.WEBVFG_REPLAY_LARGE_DOWNLINK === '1';
const sendCredits = 4;
const replyCredits = pageCredits ? 8 : sendCredits;
const inputPool = reuseInput ? Array.from({ length: sendCredits }, () => Buffer.allocUnsafe(12 + frameSize)) : [];
const memorySamples = [];
let memoryDone, memoryOutput = '', memoryError, steadyFrom, steadyUntil, report;
if (process.env.WEBVFG_REPLAY_MEMORY === '1') {
  const script = fileURLToPath(new URL('./sample-worker-memory.ps1', import.meta.url));
  const args = ['-NoProfile', '-File', script, '-HostProcessId', String(host.pid),
    '-WorkerPath', join(dirname(resolve(hostFile)), 'vfg-frames.exe')];
  if (process.env.WEBVFG_REPLAY_MAPPED_MEMORY === '1') args.push('-InputSlotBytes', String(width * height * 4));
  const sampler = spawn('pwsh.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  sampler.stdout.setEncoding('utf8').on('data', data => { memoryOutput += data; });
  memoryDone = once(sampler, 'close').then(([code]) => {
    assert.equal(code, 0, 'Memory sampler failed');
  }).catch(error => { memoryError = error; });
}
let up, down, receiver, accepted = 0, received = 0, tick = 0, failure;

try {
  const session = await rpc('start', { width, height });
  assert.ok(!session.error && !session.busy, JSON.stringify(session));
  if (tcp) connected.subscribe(remember);
  up = socket(session.port, 'frames', session.directTicket, UploadSocket);
  await event(up, 'open');
  if (separateReceiver) {
    receiver = new Worker(new URL('./replay-downlink.mjs', import.meta.url), { workerData: {
      port: session.outputPort, ticket: session.outputTicket, tcpModule: tcpModule && resolve(tcpModule), largeWindow,
    } });
    receiver.on('error', error => { failure ??= error; });
    assert.equal((await event(receiver, 'message'))[0].type, 'open');
  } else {
    down = socket(session.outputPort, 'output', session.outputTicket);
    await event(down, 'open');
  }
  const pending = event(receiver ?? down, 'message');
  up.send(JSON.stringify({ type: 'configure', output: 'midpoint-v1', generation: 1, width, height }));
  const [configuration] = await pending;
  if (receiver) assert.equal(configuration.type, 'configured');
  const configured = JSON.parse(configuration.data);
  assert.ok(configured.nv12 && configured.annexB && configured.pixelFormat === 'hevc-midpoint-v1');
  const fragments = ffmpeg ? [] : null;
  if (tcp) {
    const upload = sockets.get(session.port), download = sockets.get(session.outputPort);
    assert.ok(upload && (receiver || download), 'Missing Node WebSocket transport');
    wireEnd = receiver ? configuration.bytesRead : download.bytesRead;
    download?.prependListener('data', chunk => rawReads.push([nowMs(), download.bytesRead, chunk.length]));
    const write = upload.write;
    upload.write = function (chunk, ...args) {
      if (chunk.length < frameSize) return write.call(this, chunk, ...args);
      const group = groups.at(-1);
      group.writeCall = nowMs();
      group.uploadEnd = this.bytesWritten + chunk.length;
      const callback = typeof args.at(-1) === 'function' ? args.pop() : null;
      return write.call(this, chunk, ...args, function (...values) {
        group.writeCallback = nowMs();
        callback?.apply(this, values);
      });
    };
    tcp.start(session.port, receiver ? 0 : session.outputPort, !receiver && largeWindow);
    tcpStarted = true;
  }
  up.send(JSON.stringify({ type: 'profile', enabled: true }));

  const observe = handler => message => {
    try { handler(message); } catch (error) { failure ??= error; }
  };
  up.onmessage = observe(({ data }) => {
    const group = groups[accepted++];
    if (tcp) group.ackAt = nowMs();
    assert.equal(JSON.parse(data).accepted, group.pts);
    group.ackMs = performance.now() - group.sent;
  });
  const receive = observe(({ type, data, receivedAt = performance.now(), messageAt }) => {
    if (type === 'close') throw new Error('Replay downlink closed early');
    const notified = performance.now();
    if (tcp) {
      // The Host disables fragmentation and compression. Include all intervening profile messages.
      const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
      const header = size < 126 ? 2 : size <= 65535 ? 4 : 10;
      const start = wireEnd;
      wireEnd += header + size;
      if (typeof data !== 'string') Object.assign(groups[received], { wireStart: start, wireEnd, messageAt: messageAt ?? nowMs() });
    }
    if (typeof data === 'string') {
      const { sendTrace, ingress } = JSON.parse(data);
      assert.equal(sendTrace?.length, ingress?.length, data);
      assert.ok(sendTrace?.length, data);
      for (const [i, row] of sendTrace.entries()) {
        const packet = hostTrace.length + 1;
        assert.equal(row[0], packet);
        assert.equal(ingress[i][0], groups[packet - 1].pts);
        const details = row[10];
        hostTrace.push({ hostQueueMs: row[3], hostInputCopyMs: row[8], hostWorkerQueueMs: ingress[i][3],
          arrivedAtHost: ingress[i][1], admittedAtHost: ingress[i][2], writeFinishedAtHost: details.writeDoneEpoch,
          hostSendQueueMs: details.hostSendQueueMs, hostOutputQueueDepth: details.outputQueueDepth,
          read: row[9] ?? undefined, socketTiming: details.socketTiming, inputSlot: details.inputSlot,
          directInput: details.directInput, muxMs: details.muxMs, outputBufferReused: details.outputBufferReused,
          bitstreamDeliveryMs: details.bitstreamDeliveryMs,
          buffers: details.buffers });
      }
      return;
    }
    assert.ok(data instanceof ArrayBuffer);
    const packet = new DataView(data), group = groups[received];
    assert.ok(received ? data.byteLength > 56 : data.byteLength === 56);
    assert.equal(packet.getUint32(28, true), received + 1);
    const pictures = received ? 2 : 1, duration = packet.getUint32(52, true);
    assert.equal(packet.getUint32(32, true), pictures - 1);
    assert.equal(packet.getUint32(48, true), tick);
    assert.equal(duration, received ? 90000 / (2 * fps) : 1500);
    tick += pictures * duration;
    group.replyMs = receivedAt - group.sent;
    group.notifyMs = notified - receivedAt;
    assert.ok(group.replyMs >= 0 && group.notifyMs >= 0, 'Inconsistent receiver timestamps');
    group.muxedAtHost = packet.getFloat64(4, true);
    group.writeStartedAtHost = packet.getFloat64(12, true);
    group.bytes = data.byteLength - 56;
    if (fragments && received < 33) fragments.push(Buffer.from(data, 56));
    received++;
  });
  if (receiver) receiver.on('message', receive);
  else down.onmessage = receive;

  async function waitFor(ready, notBefore = 0) {
    const deadline = Math.max(performance.now(), notBefore) + 20000;
    while (!failure && (!ready() || performance.now() < notBefore)) {
      assert.ok(performance.now() < deadline, `Timed out after ${accepted} ACKs and ${received} replies`);
      await sleep(1);
    }
    if (failure) throw failure;
  }

  const origin = performance.now();
  let due = origin;
  for (let i = 0; i < total; i++) {
    // In page mode the fixture completes the simulated append when the sender gets the reply.
    await waitFor(() => i - accepted < sendCredits && i - received < replyCredits &&
      (!pageCredits || up.bufferedAmount <= width * height * 4), due);
    const start = (i % inputFrames) * frameSize;
    const preparation = tcp ? nowMs() : undefined;
    const packet = reuseInput ? inputPool[i % inputPool.length] : Buffer.allocUnsafe(12 + frameSize);
    const pts = i / fps;
    packet.writeUInt32LE(i === 0 ? 3 : 2);
    packet.writeDoubleLE(pts, 4);
    input.copy(packet, 12, start, start + frameSize);
    const sent = performance.now();
    groups.push({ pts, sent, scheduleMs: sent - (origin + i * period),
      pendingAcks: i - accepted, pendingReplies: i - received, buffered: up.bufferedAmount });
    if (tcp) Object.assign(groups[i], { preparation, sendAt: nowMs() });
    up.send(packet);
    if (tcp) groups[i].sendReturned = nowMs();
    groups[i].sendMs = performance.now() - sent;
    // With a tighter catch-up limit, keep the target anchored across late timers.
    const target = minIntervalMs > period / 2 ? origin + (i + 1) * period : due + period;
    due = Math.max(target, sent + minIntervalMs);
  }
  await waitFor(() => accepted === total && received === total && hostTrace.length === total - total % 12);
  receiver?.off('message', receive);
  steadyFrom = performance.timeOrigin + groups[warmup].sent;
  steadyUntil = performance.timeOrigin + groups[count - 1].sent + groups[count - 1].replyMs;
  if (tcp) {
    let samples = tcp.finish();
    tcpStarted = false;
    if (receiver) {
      const pendingSamples = event(receiver, 'message');
      receiver.postMessage('finish');
      const [result] = await pendingSamples;
      assert.equal(result.type, 'samples');
      await writeFile(join(directory, 'upload.bin'), samples);
      samples = result.samples;
      rawReads = result.reads;
    }
    assert.equal(rawReads.at(-1)[1], wireEnd, 'Unexpected WebSocket framing');
    assert.ok(samples.length && samples.length % 56 === 0);
    assert.ok(groups.every(g => g.writeCall && g.writeCallback && g.messageAt));
    await writeFile(join(directory, 'tcp.bin'), samples);
    await writeFile(join(directory, 'reads.json'), JSON.stringify(rawReads));
  }
  await rpc('stop', { sessionId: session.sessionId });
  const [header, ...rows] = (await readFile(csv, 'utf8')).trim().split(/\r?\n/);
  const fields = header.split(',');
  const data = rows.map(row => row.split(',').map(Number));
  assert.equal(data.length, count);
  for (const [index, row] of data.entries()) {
    assert.equal(row.length, fields.length);
    assert.equal(row[0], index + 1);
    assert.equal(row[1], index ? 1 : 0);
  }
  function stats(samples) {
    const sorted = samples.sort((a, b) => a - b);
    const percentile = p => sorted.length ? +sorted[Math.ceil(p * sorted.length) - 1].toFixed(4) : null;
    return { n: sorted.length, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
  }
  const steady = data.slice(warmup);
  const stages = Object.fromEntries(fields.slice(2).map((name, i) => [name,
    stats(steady.map(row => row[i + 2]).filter(value => Number.isFinite(value) && value >= 0))]));
  for (const name of ['ackMs', 'replyMs', 'notifyMs', 'sendMs', 'scheduleMs', 'bytes']) {
    stages[name] = stats(groups.slice(warmup).map(group => group[name]));
  }
  for (const name of ['hostQueueMs', 'hostInputCopyMs', 'hostWorkerQueueMs', 'muxMs', 'bitstreamDeliveryMs']) {
    stages[name] = stats(hostTrace.slice(warmup).flatMap((trace, index) =>
      name === 'bitstreamDeliveryMs' && !groups[warmup + index].bytes ? [] : [trace[name]]));
  }
  // performance.now() is shared by both boundaries here. Never subtract Host wall time from it.
  const intervals = groups.slice(warmup + 1).map((group, i) => group.sent - groups[warmup + i].sent);
  const afterNextSend = intervals.filter((gap, i) => {
    const { ackMs } = groups[warmup + i];
    return ackMs > 33 && ackMs >= gap;
  });
  intervals.sort((a, b) => a - b);
  const cadence = { minMs: intervals[0] ?? null, p05Ms: intervals[Math.ceil(intervals.length * .05) - 1] ?? null,
    ackOver33: groups.slice(warmup).filter(group => group.ackMs > 33).length,
    ackOver33AfterNextSendStarted: afterNextSend.length };
  const sentFps = (count - warmup - 1) * 1000 / (groups.at(-1).sent - groups[warmup].sent);
  let pixels;
  if (fragments) {
    const stream = join(directory, 'first-output.hevc');
    await writeFile(stream, Buffer.concat(fragments));
    const decoded = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', stream,
      '-frames:v', '32', '-fps_mode', 'passthrough', '-pix_fmt', 'nv12', '-f', 'rawvideo', '-'],
    { windowsHide: true, maxBuffer: 33 * frameSize, timeout: 120000 });
    assert.equal(decoded.status, 0, decoded.error?.message ?? decoded.stderr?.toString());
    const reference = await readFile(referencePath);
    assert.equal(decoded.stdout.length, 32 * frameSize);
    assert.equal(reference.length, decoded.stdout.length);
    const hashes = [];
    for (let i = 0; i < 32; i++) {
      const actual = decoded.stdout.subarray(i * frameSize, (i + 1) * frameSize);
      assert.ok(actual.equals(reference.subarray(i * frameSize, (i + 1) * frameSize)), `Frame ${i} differs from encoder input`);
      hashes.push(createHash('sha256').update(actual).digest('hex'));
    }
    pixels = { pictures: 32, bytes: reference.length, hashes };
  }
  report = { width, height, fps, sentFps, minIntervalMs, cadence, inputFrames, sha256: createHash('sha256').update(input).digest('hex'),
    warmup, steadyFrom, steadyUntil, accepted: count, received: count, pictures: count - 1, drainGroups: 0,
    stages, groups, hostTrace, pixels, reuseInput, separateReceiver, pageCredits, largeWindow, uploadClient: wsPath ? 'ws' : 'undici', gcEvents };
} finally {
  if (tcpStarted) tcp.finish();
  if (tcp) connected.unsubscribe(remember);
  gcObserver.disconnect();
  up?.close();
  down?.close();
  await receiver?.terminate();
  host.stdin.end();
  await closed;
  await memoryDone;
}
if (memoryDone && !memoryError) {
  for (const line of memoryOutput.trim().split(/\r?\n/).filter(Boolean)) memorySamples.push(JSON.parse(line));
  report.memory = { steadyFrom, steadyUntil, samples: memorySamples.filter(row => row.epochMs >= steadyFrom && row.epochMs <= steadyUntil) };
}
await writeFile(join(directory, 'summary.json'), JSON.stringify(report, null, 2));
if (memoryDone) {
  if (memoryError) throw memoryError;
  assert.ok(report.memory.samples.some(row => row.worker.dedicatedGpuBytes !== null), 'Missing steady-state Worker memory counters');
}
console.log(JSON.stringify({ width, height, inputFrames, accepted: count, received: count, stages: report.stages,
  pixelBytes: report.pixels?.bytes, memorySamples: report.memory?.samples.length }));
