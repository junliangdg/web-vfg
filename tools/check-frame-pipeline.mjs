import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isSharedArrayBuffer } from 'node:util/types';
import { sourceCallbackGaps, sourceTaskOverlap } from './source-task-overlap.mjs';
import { summarizeReadback } from './summarize-readback.mjs';
import { connection, direct, fixture, flush, script, startPage } from './frame-player-fixture.mjs';

const probe = { port: 14200, ticket: 'permission-ticket', proof: 'permission-proof' };
const fast = fixture();
await import('./check-track-output.mjs');
await import('./check-gap-reference.mjs');
{
  const profile = {
    capture: [
      { pts: 1000, sourceId: 0, format: 'NV12', sharedReadback: true },
      { pts: 1200, format: 'I420' },
      { pts: 1500, format: 'RGBA', sourceFormat: 'I420', rgbaReason: 'geometry' },
      { pts: 2000, format: 'RGBA' }
    ],
    rgbaFallbacks: [{ pts: 1300 }, { pts: 1500 }, { pts: 2000 }]
  };
  const report = { generation: 1, settings: { inputWidth: 962, inputHeight: 542 }, profile };
  const run = { url: 'https://video.example/watch', sourceWindow: [1, 2], timeOrigin: 1,
    start: { pts: 0.5, report: { generation: 1 } }, finish: { pts: 2, report } };
  const { groups, skipped } = await summarizeReadback([run, run, { ...run, url: 'http://localhost/test' },
    { ...run, sourceWindow: [1, 3] }]);
  const extraBytes = 962 * 542 * 2.5;
  assert.deepEqual(skipped, { duplicate: 1, incomplete: 1, unrelated: 1 });
  assert.deepEqual(groups['video.example playback 962x542'], {
    runs: 1, sent: 3, NV12: 1, sharedNV12: 1, I420: 1, RGBA: 1, rgbaPercent: 100 / 3,
    rgbaAttempts: 2, extraBytes, reasons: { 'geometry/I420': { sent: 1, extraBytes } }
  });
  const legacy = { ...report, profile: { capture: [{ pts: 1000, format: 'RGBA' }] } };
  const mixed = await summarizeReadback([{ ...run, timeOrigin: 2, finish: { pts: 2, report: legacy } }, run]);
  const group = mixed.groups['video.example playback 962x542'];
  assert.equal(group.rgbaAttempts, null);
  assert.equal(group.reasons['unknown/unknown'].sent, 1);
}
for (const [permission, expected] of [['prompt', 'prompt'], ['denied', 'denied'], ['unavailable', 'unsupported']]) {
  const page = fixture(permission);
  assert.equal(await page.loopbackState(), expected);
  assert.equal(page.sockets.length, 0);
}
assert.equal(await fixture('granted', { secure: false }).loopbackState(), 'insecure');
assert.equal(await fixture('granted', { policyAllowed: false }).loopbackState(), 'policy-blocked');
assert.equal(await fast.loopbackState(), 'granted');
for (const permission of ['denied', 'granted']) {
  const page = fixture(permission);
  assert.equal(await page.requestLoopback(probe), permission);
  assert.equal(page.requests.length, 0);
}
const permissionPrompt = fixture('prompt');
const requesting = permissionPrompt.requestLoopback(probe);
await flush();
const [request] = permissionPrompt.requests;
assert.equal(request.url, 'http://127.0.0.1:14200/permission?ticket=permission-ticket');
assert.equal(request.options.method, 'HEAD');
assert.equal(request.options.credentials, 'omit');
assert.equal(request.options.targetAddressSpace, 'loopback');
request.resolve(new Response(null, { status: 204, headers: { 'X-Web-VFG-Probe': probe.proof } }));
assert.equal(await requesting, 'reachable');
assert.equal(permissionPrompt.sockets.length, 0);
assert.equal(request.options.signal.aborted, true);
const wrongProof = fixture('prompt');
const checkingProof = wrongProof.requestLoopback(probe);
await flush();
wrongProof.requests[0].resolve(new Response(null, { status: 204, headers: { 'X-Web-VFG-Probe': 'wrong-proof' } }));
assert.equal(await checkingProof, 'unexpected-response');
const dismissedPrompt = fixture('prompt');
const dismissing = dismissedPrompt.requestLoopback(probe);
await flush();
dismissedPrompt.timeout();
assert.equal(await dismissing, 'timed-out');
assert.equal(dismissedPrompt.requests[0].options.signal.aborted, true);
const backgroundPage = fixture('prompt');
backgroundPage.document.visibilityState = 'hidden';
assert.equal(await backgroundPage.requestLoopback(probe), 'background');
assert.equal(backgroundPage.requests.length, 0);
for (const permission of ['prompt', 'denied']) {
  const page = fixture(permission);
  assert.equal(await page.verifyLoopback(probe), permission);
  assert.equal(page.requests.length, 0);
}
const failedOutput = fixture();
const verifyingOutput = failedOutput.verifyLoopback({ ...probe, port: direct.outputPort });
await flush();
const [outputProbe] = failedOutput.requests;
assert.equal(outputProbe.url, 'http://127.0.0.1:14201/permission?ticket=permission-ticket');
assert.equal(outputProbe.options.method, 'HEAD');
outputProbe.resolve(new Response(null, { status: 204, headers: { 'X-Web-VFG-Probe': probe.proof } }));
assert.equal(await verifyingOutput, 'reachable');
assert.equal(failedOutput.sockets.length, 0);
assert.throws(() => fast.frameStream({ direct: { port: 14200, ticket: 'old-host' } }), /缺少双 WebSocket/);

const stream = fast.frameStream(connection);
let received;
stream.onmessage = event => { received = event; };
const streamConnected = stream.connect();
const [uplink] = fast.sockets;
assert.equal(uplink.url, 'ws://127.0.0.1:14200/frames?ticket=direct-ticket');
assert.equal(fast.sockets.length, 1);
uplink.open();
const [, downlink] = fast.sockets;
assert.equal(downlink.url, 'ws://127.0.0.1:14201/output?ticket=output-ticket');
assert.equal(stream.readyState, 0);
downlink.open();
await streamConnected;
stream.send(new ArrayBuffer(24));
const reply = new ArrayBuffer(56);
downlink.receive(reply);
assert.equal(received.data, reply);
assert.equal(uplink.sent.length, 1);
assert.equal(stream.transport, 'direct');
stream.close();
assert.ok(fast.sockets.every(socket => socket.readyState === 3));

async function configurePage(page, capabilities) {
  const upload = page.sockets.at(-1);
  upload.open();
  const output = page.sockets.at(-1);
  output.open();
  await replyConfiguration(upload, output, capabilities);
  return { upload, output };
}
function replyConfiguration(upload, output, capabilities) {
  const { width, height, generation, output: format } = JSON.parse(upload.sent.findLast(packet => typeof packet === 'string'));
  if (!format && capabilities?.historical) {
    output.receive({ inputWidth: width, inputHeight: height, generation, pixelFormat: 'hevc-lossless',
      asyncUplink: true, nv12: true, i420Input: true, yuvColorV1: true, init: '', returnDiagnostics: true });
    return;
  }
  assert.equal(format, 'midpoint-v1');
  return output.receive({ inputWidth: width, inputHeight: height, width, height, generation, pixelFormat: 'hevc-midpoint-v1',
    asyncUplink: true, nv12: true, i420Input: true, yuvColorV1: true, annexB: true,
    mime: 'video/mp4; codecs="hvc1.1.6.L156.90"', returnDiagnostics: true, ...capabilities });
}
function uploaded(socket) {
  return socket.sent.filter(packet => packet instanceof ArrayBuffer);
}
const timestamp = packet => new DataView(packet).getFloat64(4, true);
function fragmentFor(packet, tick) {
  return trackReply(tick, !(new DataView(packet).getUint32(0, true) & 1));
}

function lifecyclePage(options) {
  const page = fixture('granted', { fps: 30, ...options });
  page.video.currentSrc = 'https://video.example/movie.mp4';
  page.sourceCadence(page.video);
  for (let i = 0; i < 10; i++) page.frame(i);
  const inspect = (retryFailed = false) => page.message({ type: 'webvfg-frame-inspect', ...connection,
    playingOnly: true, autoFollow: true, retryFailed });
  async function connect() {
    const started = page.message({ type: 'webvfg-frame-start', ...connection, playingOnly: true });
    const sockets = await configurePage(page);
    assert.equal((await started).error, undefined);
    return sockets;
  }
  function hide(hidden) {
    page.document.hidden = hidden;
    page.document.dispatchEvent(new Event('visibilitychange'));
  }
  return { page, inspect, connect, hide };
}

for (const mode of ['upload', 'output', 'worker_timeout', 'frame_processing_failed']) {
  const { page, inspect, connect, hide } = lifecyclePage();
  for (const delay of [1000, 3000, 8000, undefined]) {
    const sockets = await connect();
    hide(true);
    if (sockets[mode]) sockets[mode].onclose({ code: 1006 });
    else sockets.output.receive({ errorCode: mode, error: 'worker failed' });
    assert.ok(page.sockets.every(socket => socket.readyState === 3));
    assert.equal((await inspect()).canStart, false);
    hide(false);
    assert.equal(page.notifications.at(-1), 'webvfg-source-resumed');
    page.advance(delay ? delay - 1 : 60000);
    assert.ok((await inspect()).startFailed);
    if (!delay) break;
    page.advance(1);
    page.timeout();
    assert.ok((await inspect()).canStart);
  }
  assert.ok((await inspect(true)).canStart);
}

{
  const { page, inspect, connect } = lifecyclePage();
  const { output } = await connect();
  output.receive({ errorCode: 'invalid_configuration', error: 'invalid' });
  page.advance(60000);
  assert.ok((await inspect()).startFailed);
}

for (const mode of ['hidden', 'pause', 'ended']) {
  const { page, inspect, connect, hide } = lifecyclePage();
  await connect();
  if (mode === 'hidden') hide(true);
  else {
    page.video.paused = true;
    page.video.ended = mode === 'ended';
    page.video.dispatchEvent(new Event(mode));
  }
  page.advance(30000);
  page.timeout();
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
  assert.equal(page.outputVideo.srcObject, null);
  assert.equal((await inspect()).canStart, false);
  if (mode === 'hidden') hide(false);
  else {
    page.video.paused = page.video.ended = false;
    page.video.dispatchEvent(new Event('playing'));
  }
  assert.ok((await inspect()).canStart);
  assert.equal(page.notifications.at(-1), 'webvfg-source-resumed');
}

for (const mode of ['playing', 'idle', 'paused', 'changed', 'seek', 'stop', 'rejected']) {
  const { page, inspect, connect, hide } = lifecyclePage();
  await connect();
  let plays = 0;
  page.video.play = async () => { plays++; if (mode === 'rejected') throw Error('denied'); };
  hide(true);
  if (mode === 'idle') { page.advance(30000); page.timeout(); }
  page.video.paused = mode === 'paused';
  page.document.dispatchEvent(new Event('freeze'));
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
  page.video.paused = true;
  if (mode === 'changed') page.video.currentSrc += '?changed';
  if (mode === 'seek') page.video.currentTime += 10;
  if (mode === 'stop') await page.message({ type: 'webvfg-frame-stop' });
  page.document.dispatchEvent(new Event('resume'));
  await inspect();
  assert.equal(plays, 0);
  hide(false);
  await inspect();
  await inspect();
  assert.equal(plays, Number(['playing', 'idle', 'rejected'].includes(mode)), mode);
}

{
  const { page, connect, hide } = lifecyclePage();
  const { upload } = await connect();
  page.frame(10);
  hide(true);
  page.advance(3000);
  page.timeout();
  assert.equal(page.openFrames, 0);
  hide(false);
  page.frame(120);
  page.copies[1]();
  await flush();
  page.copies[0]();
  await flush();
  assert.equal(uploaded(upload).length, 1);
  assert.equal(timestamp(uploaded(upload)[0]), 4);
  assert.ok(new DataView(uploaded(upload)[0]).getUint32(0, true) & 1);
  await page.message({ type: 'webvfg-frame-stop' });
  assert.equal(page.openFrames, 0);
}
{
  const { page, connect } = lifecyclePage();
  await connect();
  page.frame(10);
  page.frame(11);
  await page.message({ type: 'webvfg-frame-stop' });
  assert.equal(page.openFrames, 0);
  page.copies[1]();
  page.copies[0]();
  await flush();
  assert.equal(page.openFrames, 0);
}
console.log('Background suspension, freeze, bounded recovery and stale readback passed.');

{
  // A long system sleep can advance wall time independently of the compositor clock.
  let wall = 0;
  const { page, inspect, connect } = lifecyclePage({ wallClock: { now: () => wall }, presentWrites: true });
  (await connect()).output.onclose({ code: 1006 });
  page.advance(1000);
  page.timeout();
  const { upload, output } = await connect();
  let tick = 0;
  for (let i = 40; i <= 205; i++) {
    page.frame(i);
    page.render();
    page.copies.at(-1)();
    await flush();
    const input = uploaded(upload).at(-1);
    upload.receive({ accepted: timestamp(input) });
    output.receive(fragmentFor(input, tick));
    tick += i === 40 ? 1500 : 3000;
    await flush();
  }
  assert.ok(page.report().counters.drawnSynthetic > 100);
  const resets = page.report().counters.resets;
  wall += 120000;
  page.render(7500);
  assert.equal(page.report().counters.resets, resets + 1);
  assert.ok(!('webVfgHidden' in page.video.dataset));
  page.frame(226);
  page.copies.at(-1)();
  await flush();
  assert.equal(new DataView(uploaded(upload).at(-1)).getUint32(0, true) & 1, 1);
  output.onclose({ code: 1006 });
  page.advance(1000);
  assert.ok((await inspect()).canStart, 'Stable playback replenishes the automatic retry budget');
}

for (const [stage, fail, expected] of [
  ['upload', socket => socket.onerror(), /源帧上传 WebSocket 握手失败（127\.0\.0\.1:14200），已保留原视频/],
  ['upload', (_socket, page) => page.timeout(), /源帧上传 WebSocket 握手超时（127\.0\.0\.1:14200），已保留原视频/],
  ['output', socket => socket.onerror(), /HEVC 回传 WebSocket 握手失败（127\.0\.0\.1:14201），已保留原视频/],
  ['output', (_socket, page) => page.timeout(), /HEVC 回传 WebSocket 握手超时（127\.0\.0\.1:14201），已保留原视频/],
  ['output', socket => socket.onclose({ code: 1006 }), /HEVC 回传 WebSocket 握手期间连接关闭，关闭码 1006/],
]) {
  const page = fixture();
  const { connected } = startPage(page);
  const rejected = assert.rejects(connected, error => {
    assert.match(error.message, expected);
    assert.equal(error.handshake.stage, stage);
    assert.doesNotMatch(error.handshake.summary, /已保留原视频/);
    return true;
  });
  if (stage === 'output') page.sockets[0].open();
  fail(page.sockets.at(-1), page);
  await rejected;
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
  assert.match(page.document.documentElement.dataset.webVfgLastStatus, expected);
}

for (const [locale, errorCode, expected] of [
  ['zh-CN', 'invalid_frame', /无法读取源帧.*已保留原视频/],
  ['en-US', 'initialization_failed', /could not initialize NVIDIA interpolation.*original video keeps playing/],
  ['fr-FR', 'worker_timeout', /frame worker timed out.*original video keeps playing/],
  ['en-US', 'future_code', /native host encountered an error.*original video keeps playing/],
  ['zh-CN', undefined, /本机后台发生错误.*已保留原视频/],
]) {
  const page = fixture('granted', { locale });
  const { connected } = startPage(page);
  const { output } = await configurePage(page);
  await connected;
  output.receive({ errorCode, error: 'Private Host diagnostic for the log' });
  const status = page.document.documentElement.dataset.webVfgLastStatus;
  assert.match(status, expected);
  assert.doesNotMatch(status, /Private Host diagnostic|future_code/);
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
}

const color601 = { transfer: 'smpte170m', primaries: 'smpte170m', matrix: 'smpte170m', fullRange: false };
for (const [frame, capabilities, flags, reason] of [
  [{ color: color601, crop: { x: 2, y: 4 } }, {}, 0, 'trackColor'],
  [{ format: 'I420', color: { ...color601, fullRange: true } }, {}, 0, 'trackColor'],
  [{ format: 'I420', color: { primaries: 'bt470bg', matrix: 'bt470bg' } }, {}, 0, 'trackColor'],
  [{ color: { fullRange: true } }, {}, 2 | 64],
  [{ color: { matrix: 'smpte170m' } }, {}, 2 | 32],
  [{ color: { matrix: 'smpte170m' }, crop: { x: 2, y: 4 } }, {}, 2 | 32],
  [{ color: { matrix: 'smpte170m', fullRange: true } }, {}, 2 | 32 | 64],
  [{ color: { matrix: 'smpte170m', fullRange: true } }, { yuvColorV1: false }, 0, 'hostColor'],
  [{ color: { matrix: 'smpte170m', transfer: 'smpte170m' } }, {}, 0, 'trackColor'],
  [{ color: { matrix: 'smpte170m', primaries: 'smpte170m' } }, {}, 0, 'trackColor'],
  [{ color: { matrix: 'bt470bg' } }, {}, 0, 'trackColor'],
  [{ color: { matrix: 'smpte170m' } }, { yuvColorV1: false }, 0, 'hostColor'],
  [{ format: 'I420', color: { matrix: 'smpte170m' } }, {}, 0, 'trackColor'],
  [{ color: { ...color601, primaries: null } }, {}, 0, 'missingColor'],
  [{ color: { fullRange: null } }, {}, 0, 'missingColor'],
  [{ color: { matrix: 'bt2020-ncl' } }, {}, 0, 'matrix'],
  [{ color: { transfer: null } }, {}, 0, 'missingColor'],
  [{ color: { transfer: 'linear' } }, {}, 0, 'transfer'],
  [{ color: { primaries: 'bt2020' } }, {}, 0, 'primaries'],
  [{ format: 'I422' }, {}, 0, 'format'],
  [{ color: color601, crop: { x: 1 } }, {}, 0, 'geometry'],
  [{ color: color601 }, { yuvColorV1: undefined }, 0, 'hostColor'],
  [{}, { yuvColorV1: undefined }, 2],
  [{ format: 'I420' }, { yuvColorV1: undefined }, 8],
  [{ format: 'I420' }, { i420Input: false }, 0, 'hostLayout'],

]) {
  const page = fixture('granted', { frame });
  const { connected, session } = startPage(page, undefined, 'detailed');
  const { upload } = await configurePage(page, capabilities);
  await connected;
  assert.equal(page.video.callbacks.size, 1);
  page.frame(10);
  assert.equal(page.openFrames, flags & 2 ? 1 : 2);
  assert.equal(page.copyOptions[0]?.format, flags ? undefined : 'RGBA');
  assert.equal(page.copyTargets[0].length, flags ? 24 : 64);
  assert.equal(isSharedArrayBuffer(page.copyTargets[0].buffer), !!(flags & 2));
  page.copyTargets[0].fill(42);
  page.copies[0]();
  await flush();
  assert.equal(page.clonedFrames, 0);
  assert.equal(page.openFrames, 1, 'Only the local original should remain after readback');
  const [packet] = uploaded(upload);
  assert.equal(new DataView(packet).getUint32(0, true), flags | 1);
  assert.deepEqual([...new Uint8Array(packet, 12)], Array(flags ? 24 : 64).fill(42));
  upload.receive({ accepted: timestamp(packet) });
  const { counters, profile } = page.report();
  assert.equal(counters[flags & 8 ? 'i420Inputs' : flags & 2 ? 'nv12Inputs' : 'rgbaInputs'], 1);
  assert.equal(profile.capture[0].formatFlags, flags);
  assert.equal(profile.capture[0].rgbaReason, reason);
  assert.equal(profile.rgbaFallbacks.length, Number(!flags));
  if (!flags) {
    assert.equal(profile.rgbaFallbacks[0].reason, reason);
    assert.equal(profile.rgbaFallbacks[0].sourceFormat, frame.format ?? 'NV12');
    assert.equal(profile.rgbaFallbacks[0].copyCallMs, 0);
    page.render(1300);
    assert.match(page.panel.innerText, /RGBA 回退（.+）/);
  }
  session.stop();
  page.frame(11);
  assert.equal(page.video.callbacks.size, 1);
  assert.equal(page.copies.length, 1);
  assert.equal(page.openFrames, 0);
}

// A matrix-only NV12 source can still use the original canvas path if
// neither destination works. Never start another copy after a seek.
for (const scenario of ['ordinary', 'canvas', 'seek', 'failure']) {
  const page = fixture('granted', { frame: { color: { matrix: 'smpte170m' } } });
  const { session, connected } = startPage(page, undefined, 'detailed');
  const { upload } = await configurePage(page);
  await connected;
  page.frame(10);
  page.copies[0](new Error('shared unavailable'));
  await flush();
  assert.equal(page.copyTargets[1].byteLength, 24);
  assert.ok(!isSharedArrayBuffer(page.copyTargets[1].buffer));
  if (scenario === 'seek') page.video.dispatchEvent(new Event('seeking'));
  page.copies[1](scenario === 'ordinary' ? undefined : new Error('native unavailable'));
  await flush();
  if (scenario === 'canvas' || scenario === 'failure') {
    assert.equal(page.copyOptions[2].format, 'RGBA');
    assert.equal(page.copyTargets[2].byteLength, 64);
    page.copies[2](scenario === 'failure' ? new Error('canvas unavailable') : undefined);
    await flush();
  } else assert.equal(page.copies.length, 2);
  if (scenario === 'seek' || scenario === 'failure') {
    assert.equal(uploaded(upload).length, 0);
    assert.equal(page.openFrames, 0);
  } else {
    const [packet] = uploaded(upload);
    assert.equal(packet.byteLength, 12 + (scenario === 'canvas' ? 64 : 24));
    assert.equal(new DataView(packet).getUint32(0, true), scenario === 'canvas' ? 1 : 35);
    assert.equal(page.report().profile.rgbaFallbacks.length, Number(scenario === 'canvas'));
    upload.receive({ accepted: timestamp(packet) });
  }
  session.stop();
  assert.equal(page.openFrames, 0);
}

// A failed shared copy alone must not disable native reads. Once both
// destinations fail, allow only one probe and preserve the submission order.
for (const outcome of ['success', 'failure', 'range', 'reconfigure', 'seek']) {
  const color = { matrix: 'smpte170m', fullRange: true };
  const page = fixture('granted', { frame: { color }, fps: 30 });
  const { session, connected } = startPage(page, undefined, 'detailed');
  const { upload, output } = await configurePage(page);
  await connected;
  async function complete(format, fail = false) {
    assert.equal(page.copyFormats.at(-1), format);
    page.copies.at(-1)(fail ? new Error('readback unavailable') : undefined);
    await flush();
  }
  page.frame(10, page.video, 400);
  await complete('NV12', true);
  assert.ok(!isSharedArrayBuffer(page.copyTargets.at(-1).buffer));
  await complete('NV12', true);
  await complete('RGBA');
  const [first] = uploaded(upload);
  assert.equal(new DataView(first).getUint32(0, true), 1);
  upload.receive({ accepted: timestamp(first) });
  page.frame(11, page.video, 450);
  await complete('RGBA');
  assert.equal(page.copies.length, 4);
  const report = page.report().profile;
  assert.deepEqual(report.capture.map(r => r.rgbaReason), ['readback', 'readback']);
  upload.receive({ accepted: timestamp(uploaded(upload)[1]) });
  if (outcome === 'range') {
    color.fullRange = false;
    page.frame(12, page.video, 500);
    await complete('NV12');
    assert.equal(new DataView(uploaded(upload)[2]).getUint32(0, true), 34);
  } else if (outcome === 'reconfigure') {
    page.video.videoWidth = 6;
    page.frame(12, page.video, 500);
    await replyConfiguration(upload, output);
    page.frame(13, page.video, 550);
    await complete('NV12');
  } else {
    page.frame(12, page.video, 2401);
    assert.ok(isSharedArrayBuffer(page.copyTargets.at(-1).buffer));
    const probe = page.copies.at(-1);
    page.frame(13, page.video, 2402);
    await complete('RGBA');
    assert.equal(uploaded(upload).length, 2);
    if (outcome === 'seek') page.video.dispatchEvent(new Event('seeking'));
    probe(outcome === 'success' ? undefined : new Error('probe failed'));
    await flush();
    if (outcome === 'seek') {
      assert.equal(uploaded(upload).length, 2);
      for (let i = 14; i < 23; ++i) page.frame(i, page.video, 2500 + i);
    } else {
      if (outcome === 'failure') {
        await complete('NV12', true);
        await complete('RGBA');
      }
      const packets = uploaded(upload).slice(2);
      assert.equal(packets.length, 2);
      assert.ok(timestamp(packets[0]) < timestamp(packets[1]));
      for (const packet of packets) upload.receive({ accepted: timestamp(packet) });
    }
    page.frame(23, page.video, 5500);
    await complete(outcome === 'failure' ? 'RGBA' : 'NV12');
  }
  session.stop();
  assert.equal(page.openFrames, 0);
}

const trackLimits = { longSide: 3840, shortSide: 2160, frameRate: 60 };
const trackConfig = { width: 2560, height: 1440, pixelFormat: 'hevc-midpoint-v1',
  annexB: true, mime: 'video/mp4; codecs="hvc1.1.6.L156.90"' };
function trackReply(tick, pair = false) {
  const packet = new ArrayBuffer(pair ? 62 : 56);
  const view = new DataView(packet);
  view.setUint32(32, Number(pair), true);
  view.setUint32(48, tick, true);
  view.setUint32(52, 1500, true);
  if (pair) new Uint8Array(packet, 56).set([0, 0, 0, 1, 64, 1]);
  return packet;
}

{
  const writes = [], track = { async write(frame) { writes.push(frame.timestamp); } };
  const page = fixture('granted', { width: 2560, height: 1440, fps: 30, track });
  const { session, connected } = startPage(page, trackLimits, 'detailed');
  const { upload, output } = await configurePage(page, trackConfig);
  await connected;
  async function send(i) {
    const before = page.copies.length;
    page.frame(i);
    assert.equal(page.copies.length, before + 1);
    page.copies.at(-1)();
    await flush();
    upload.receive({ accepted: timestamp(uploaded(upload).at(-1)) });
  }
  await send(10);
  output.receive(trackReply(0));
  await send(11);
  page.advance(92);
  page.timeout();
  await flush();
  assert.deepEqual(writes, [333333]);
  // The first HEVC reply arrives after the midpoint's nominal deadline.
  page.advance(30);
  output.receive(trackReply(1500, true));
  assert.equal(track.decoder.chunk.type, 'key');
  assert.equal(track.decoder.chunk.timestamp, 350000);
  page.advance(20);
  assert.equal(page.report().media.missed, 0);
  track.decoder.complete();
  await flush();
  assert.deepEqual(writes, [333333, 350000]);
  page.advance(12);
  page.timeout();
  await flush();
  assert.deepEqual(writes, [333333, 350000, 366667]);
  assert.equal(page.report().media.queued, 0);
  assert.equal(page.openFrames, 0);
  await send(12);
  output.receive(trackReply(4500, true));
  const stale = track.decoder;
  page.video.dispatchEvent(new Event('seeking'));
  stale.complete();
  assert.equal(page.openFrames, 0);
  assert.equal(page.report().media.targetLeadMs, 125);
  for (let i = 14; i < 23; i++) page.frame(i);
  await send(23);
  output.receive(trackReply(7500));
  await send(24);
  output.receive(trackReply(9000, true));
  await send(25);
  track.decoder.error(Error('track unavailable'));
  assert.ok(track.stopped);
  assert.equal(page.openFrames, 0);
  output.receive(trackReply(12000, true)); // Queued under the old configuration.
  const request = JSON.parse(upload.sent.at(-1));
  assert.equal(request.generation, 2);
  assert.equal(request.output, 'midpoint-v1');
  await replyConfiguration(upload, output);
  await flush();
  assert.equal(page.report().settings.pixelFormat, 'hevc-midpoint-v1');
  session.stop();
  assert.equal(page.openFrames, 0);
}
// A failed play promise can arrive after a seek, before the new cadence
// permits a configuration request. Retry exactly once at the next valid sample.
{
  const track = {};
  const page = fixture('granted', { width: 2560, height: 1440, fps: 30, track });
  const { session, connected } = startPage(page, trackLimits);
  let rejectPlay;
  page.outputVideo.play = () => new Promise((_, reject) => { rejectPlay = reject; });
  const { upload, output } = await configurePage(page, trackConfig);
  await connected;
  page.video.dispatchEvent(new Event('seeking'));
  rejectPlay(Error('Track unavailable after seek'));
  await flush();
  assert.ok(track.stopped);
  assert.equal(page.outputVideo.srcObject, null);
  for (let i = 20; i < 29; i++) page.frame(i);
  assert.equal(upload.sent.length, 1);
  page.frame(29);
  assert.equal(upload.sent.length, 2);
  assert.deepEqual(JSON.parse(upload.sent[1]), { type: 'configure', output: 'midpoint-v1', gapReferenceV1: true, width: 2560, height: 1440, generation: 2 });
  await replyConfiguration(upload, output);
  await flush();
  assert.equal(page.report().settings.pixelFormat, 'hevc-midpoint-v1');
  session.stop();
  assert.equal(page.openFrames, 0);
}
// The single-slot measurement must retain only the latest waiting frame and
// must still discard an in-flight copy when playback seeks.
{
  const player = script.replace('const readbackConcurrency = 2;', 'const readbackConcurrency = 1;');
  const single = fixture('granted', { player });
  const { session, connected } = startPage(single);
  const { upload } = await configurePage(single);
  await connected;
  single.frame(10);
  single.frame(11);
  single.frame(12);
  assert.equal(single.copies.length, 1);
  assert.equal(single.openFrames, 2);
  single.copies[0]();
  await flush();
  assert.equal(single.copyTargets[1].buffer, single.copyTargets[0].buffer);
  single.copies[1]();
  await flush();
  assert.deepEqual(uploaded(upload).map(packet => Math.round(timestamp(packet) * 60)), [10, 12]);
  single.frame(13);
  single.video.dispatchEvent(new Event('seeking'));
  single.copies[2]();
  await flush();
  assert.equal(uploaded(upload).length, 2);
  session.stop();
  assert.equal(single.openFrames, 0);
}

const page = fixture();
const { connected } = startPage(page);
const { upload, output } = await configurePage(page);
await connected;
page.frame(10);
page.frame(11);
const [first, second] = page.copyTargets;
assert.ok(isSharedArrayBuffer(first.buffer) && isSharedArrayBuffer(second.buffer));
assert.notEqual(first.buffer, second.buffer);
first.fill(0xa5);
second.fill(0x5a);
page.copies[1]();
await flush();
assert.equal(uploaded(upload).length, 0);
page.copies[0]();
await flush();
assert.deepEqual(uploaded(upload).map(packet => Math.round(timestamp(packet) * 60)), [10, 11]);
assert.deepEqual([...new Uint8Array(uploaded(upload)[0], 12)], Array(24).fill(0xa5));
assert.deepEqual([...new Uint8Array(uploaded(upload)[1], 12)], Array(24).fill(0x5a));

page.frame(12);
page.video.dispatchEvent(new Event('seeking'));
page.copies[2]();
await flush();
assert.equal(uploaded(upload).length, 2);
for (const packet of uploaded(upload)) upload.receive({ accepted: timestamp(packet) });
for (let index = 13; index < 23; index++) page.frame(index);
page.copies[3](new TypeError('Shared destination unavailable'));
await flush();
assert.ok(!isSharedArrayBuffer(page.copyTargets[4].buffer));
page.copyTargets[4].fill(0x7f);
page.copies[4]();
await flush();
assert.deepEqual([...new Uint8Array(uploaded(upload)[2], 12)], Array(24).fill(0x7f));
output.onclose({ code: 1006 });
assert.ok(page.sockets.every(socket => socket.readyState === 3));
const { counters } = JSON.parse(page.document.documentElement.dataset.webVfgLastReport);
assert.equal(counters.asyncNv12Readbacks, 2);
assert.equal(counters.asyncNv12Fallbacks, 1);
const qhd = fixture('granted', { width: 2560, height: 1440, fps: 30 });
qhd.sourceCadence(qhd.video);
const { session: qhdSession, connected: qhdConnected } = startPage(qhd, { longSide: 2560, shortSide: 1440, frameRate: 60 });
const { upload: qhdSocket } = await configurePage(qhd);
await qhdConnected;
qhd.frame(10);
assert.equal(qhd.copies.length, 1);
qhd.copies[0]();
await flush();
qhdSocket.bufferedAmount = 1024 * 1024;
qhd.frame(11);
assert.equal(qhd.copies.length, 1);
qhd.advance(1);
qhd.timeout();
assert.equal(qhd.copies.length, 1);
qhdSocket.bufferedAmount = 0;
qhd.advance(1);
qhd.timeout();
assert.equal(qhd.copies.length, 2);
qhd.copies[1]();
await flush();
qhdSocket.receive({ accepted: 10 / 30 });
qhdSocket.receive({ accepted: 11 / 30 });
qhdSocket.bufferedAmount = 1024 * 1024;
qhd.frame(12);
qhd.advance(6);
qhd.timeout();
assert.equal(qhd.copies.length, 3);
qhd.copies[2]();
await flush();
qhd.frame(13);
qhd.video.dispatchEvent(new Event('seeking'));
qhdSocket.receive({ accepted: 12 / 30 });
assert.equal(qhd.copies.length, 3);
qhdSession.stop();
const qhdCounters = JSON.parse(qhd.document.documentElement.dataset.webVfgLastReport).counters;
assert.equal(qhdCounters.uplinkReadbackWaits, 3);
assert.equal(qhdCounters.queueDrops, 0);

{
  const fourK = fixture('granted', { width: 3840, height: 2160, fps: 30 });
  const { connected } = startPage(fourK, { longSide: 3840, shortSide: 2160, frameRate: 60 });
  const { upload, output } = await configurePage(fourK);
  await connected;
  const backlog = 1024 * 1024;
  const hardBacklog = 2 * backlog;
  upload.bufferedAmount = hardBacklog;
  fourK.frame(10);
  fourK.frame(11);
  fourK.copyTargets[0].fill(0x5a);
  fourK.copies[1]();
  await flush();
  fourK.copies[0]();
  await flush();
  assert.equal(uploaded(upload).length, 0);
  fourK.advance(9);
  fourK.timeout();
  assert.equal(uploaded(upload).length, 0);
  upload.bufferedAmount = 0;
  fourK.advance(1);
  fourK.timeout();
  assert.deepEqual(uploaded(upload).map(timestamp), [10 / 30, 11 / 30]);
  assert.ok(new Uint8Array(uploaded(upload)[0], 12).every(byte => byte === 0x5a));
  for (const packet of uploaded(upload)) upload.receive({ accepted: timestamp(packet) });

  // Changing watermarks keeps the budget anchored to the first wait.
  upload.bufferedAmount = hardBacklog;
  fourK.frame(12);
  fourK.copies[2]();
  await flush();
  upload.bufferedAmount = backlog;
  fourK.advance(9);
  fourK.timeout();
  assert.equal(uploaded(upload).length, 3);

  fourK.frame(13);
  fourK.copies[3]();
  await flush();
  fourK.video.dispatchEvent(new Event('seeking'));
  upload.receive({ accepted: 12 / 30 });
  assert.equal(uploaded(upload).length, 3);

  for (let index = 14; index < 24; ++index) fourK.frame(index);
  fourK.copies[4]();
  await flush();
  fourK.video.videoWidth = 1920;
  fourK.video.videoHeight = 1080;
  fourK.timeout();
  await replyConfiguration(upload, output);
  fourK.frame(24);
  fourK.copies[5]();
  await flush();
  assert.deepEqual(uploaded(upload).map(timestamp), [10 / 30, 11 / 30, 12 / 30, 24 / 30]);
  assert.equal(uploaded(upload).at(-1).byteLength, 12 + 1920 * 1080 * 1.5);

  fourK.video.videoWidth = 3840;
  fourK.video.videoHeight = 2160;
  fourK.frame(25);
  await replyConfiguration(upload, output);
  upload.bufferedAmount = hardBacklog;
  fourK.frame(26);
  fourK.advance(80);
  fourK.copies[6]();
  await flush();
  fourK.advance(11);
  fourK.timeout();
  assert.equal(uploaded(upload).length, 4);
  fourK.frame(30);
  upload.bufferedAmount = backlog;
  fourK.copies[7]();
  await flush();
  assert.equal(fourK.copyTargets[7].buffer, fourK.copyTargets[6].buffer);
  upload.bufferedAmount = hardBacklog;
  fourK.advance(15);
  fourK.timeout();
  assert.equal(uploaded(upload).length, 4);
  fourK.advance(1);
  fourK.timeout();
  assert.equal(timestamp(uploaded(upload).at(-1)), 30 / 30);
  fourK.frame(31);
  fourK.copies[8]();
  await flush();
  output.onclose({ code: 1006 });
  assert.equal(uploaded(upload).length, 5);
  assert.ok(fourK.sockets.every(socket => socket.readyState === 3));
  assert.equal(JSON.parse(fourK.document.documentElement.dataset.webVfgLastReport).counters.expiredDrops, 1);
}

// Below the soft watermark a pending ACK alone must not delay a 4K send.
{
  const page = fixture('granted', { width: 3840, height: 2160, fps: 30 });
  const { session, connected } = startPage(page, { longSide: 3840, shortSide: 2160, frameRate: 60 }, 'detailed');
  const { upload } = await configurePage(page);
  await connected;
  for (const index of [10, 11]) {
    page.frame(index);
    page.copies.at(-1)();
    await flush();
    upload.bufferedAmount = 128 * 1024 - 1;
  }
  assert.deepEqual(uploaded(upload).map(timestamp), [10 / 30, 11 / 30]);
  assert.equal(page.report().recent.pendingAdmissions, 2);
  for (const packet of uploaded(upload)) upload.receive({ accepted: timestamp(packet) });
  assert.equal(page.report().recent.pendingAdmissions, 0);
  assert.equal(page.openFrames, 2); // Local originals are retained until the group returns.
  session.stop();
  assert.equal(page.openFrames, 0);
}

// Hold ACKs until the uplink credit is exhausted. Only the newest unread frame survives.
{
  const page = fixture('granted', { fps: 30 });
  const { session, connected } = startPage(page);
  const { upload } = await configurePage(page);
  await connected;
  for (let index = 10; index < 14; index++) {
    page.frame(index);
    page.copies.at(-1)();
    await flush();
  }
  for (let index = 14; index < 24; index++) page.frame(index);
  assert.equal(page.copies.length, 4);
  assert.equal(page.openFrames, 5);
  upload.receive({ accepted: 10 / 30 });
  assert.equal(page.copies.length, 5);
  page.copies.at(-1)();
  await flush();
  assert.deepEqual(uploaded(upload).map(timestamp), [10, 11, 12, 13, 23].map(index => index / 30));
  page.frame(24);
  page.video.dispatchEvent(new Event('seeking'));
  assert.equal(page.openFrames, 0);
  upload.receive({ accepted: 11 / 30 });
  assert.equal(page.copies.length, 5);
  session.stop();
}

// A quiet socket has no drain event. Retry without a new source callback, and expire stale frames.
{
  const page = fixture('granted', { fps: 30 });
  const { session, connected } = startPage(page);
  const { upload } = await configurePage(page);
  await connected;
  upload.bufferedAmount = 100;
  page.frame(10);
  page.advance(4);
  page.timeout();
  assert.equal(page.copies.length, 0);
  upload.bufferedAmount = 0;
  page.advance(4);
  page.timeout();
  assert.equal(page.copies.length, 1);
  page.copies[0]();
  await flush();
  assert.deepEqual(uploaded(upload).map(timestamp), [10 / 30]);
  upload.bufferedAmount = 100;
  page.frame(11);
  page.advance(41);
  page.timeout();
  assert.equal(page.openFrames, 1);
  assert.equal(page.copies.length, 1);
  page.frame(13);
  assert.equal(page.openFrames, 2);
  upload.onclose({ code: 1006 });
  assert.equal(page.openFrames, 0);
  session.stop();
}

let releaseWrite;
const stalledTrack = { write() { return new Promise(resolve => { releaseWrite = resolve; }); } };
const slow = fixture('granted', { fps: 30, track: stalledTrack });
const slowSession = startPage(slow, undefined, 'detailed');
const slowSockets = await configurePage(slow);
await slowSession.connected;
await flush();

for (let index = 10; index < 18; index++) {
  slow.frame(index);
  slow.copyTargets.at(-1).fill(index);
  slow.copies.at(-1)();
  await flush();
  const packet = uploaded(slowSockets.upload).at(-1);
  if (Math.round(timestamp(packet) * 30) === index) {
    slowSockets.upload.receive({ accepted: timestamp(packet) });
    slowSockets.output.receive(fragmentFor(packet, index === 10 ? 0 : 1500 + (index - 11) * 3000));
    if (index > 10) stalledTrack.decoder.complete();
  }
}
slow.frame(18);
slow.frame(19);
assert.equal(slow.copies.length, 8);
assert.equal(slow.report().media.queued, 8);
assert.equal(uploaded(slowSockets.upload).length, 8);
assert.equal(slow.report().media.held, 7);
releaseWrite();
await flush();
assert.equal(slow.copies.length, 9);
slow.copyTargets.at(-1).fill(19);
slow.copies.at(-1)();
await flush();

assert.equal(Math.round(timestamp(uploaded(slowSockets.upload).at(-1)) * 30), 19);
assert.deepEqual([...new Uint8Array(uploaded(slowSockets.upload).at(-1), 12)], Array(24).fill(19));
// One dropped input between frames 17 and 19, with stable cadence and matching scene.
assert.equal(new DataView(uploaded(slowSockets.upload).at(-1)).getUint32(0, true) & 1, 0);
assert.equal(slow.report().counters.bridgedGaps, 1);
assert.equal(slow.report().counters.appended, 1);
assert.ok(slow.report().profile.blocking.replyCreditDrops.totalMs > 30);
slow.video.dispatchEvent(new Event('seeking'));
slowSockets.upload.receive({ accepted: 19 / 30 });
slowSockets.output.receive(fragmentFor(uploaded(slowSockets.upload).at(-1), 19 * 3000, 19));
releaseWrite();
await flush();
assert.equal(slow.openFrames, 0);
assert.equal(slow.report().recent.counts.appended, 0);
assert.equal(slow.report().recent.counts.accepted, 0);
assert.equal(slow.report().recent.counts.received, 0);
assert.deepEqual(slow.report().profile.blocking, {});

for (let index = 20; index < 30; index++) slow.frame(index);
assert.equal(slow.copies.length, 10);
assert.equal(slow.openFrames, 1);
const obsoleteCopy = slow.copies.at(-1);
slow.video.videoWidth = 6;
slow.frame(30);
await replyConfiguration(slowSockets.upload, slowSockets.output);
await flush();

obsoleteCopy();
await flush();
assert.equal(uploaded(slowSockets.upload).length, 9);
slow.frame(31);
slow.copies.at(-1)();
await flush();
const resizedPacket = uploaded(slowSockets.upload).at(-1);
assert.equal(resizedPacket.byteLength, 12 + 6 * 4 * 1.5);
slowSockets.upload.receive({ accepted: 31 / 30 });
slowSockets.output.receive(fragmentFor(resizedPacket, 0, 31));
slowSockets.output.onclose({ code: 1006 });

assert.equal(slow.openFrames, 0);
assert.ok(slow.sockets.every(socket => socket.readyState === 3));

{
  const page = fixture('granted', { fps: 30 });
  const { connected } = startPage(page);
  const { upload, output } = await configurePage(page);
  await connected;
  await flush();
  const stream = page.outputVideo.srcObject;
  const player = page.outputVideo;

  async function capture(index, video, at) {
    const sent = uploaded(upload).length;
    page.frame(index, video, at);
    page.copies.at(-1)();
    await flush();
    assert.equal(uploaded(upload).length, sent + 1);
    return uploaded(upload).at(-1);
  }
  async function reply(packet, tick, marker) {
    upload.receive({ accepted: timestamp(packet) });
    output.receive(fragmentFor(packet, tick, marker));
    await flush();
  }

  await reply(await capture(10), 0, 10);

  await reply(await capture(11), 1500, 11);

  page.render(370);
  page.presentOutput(3000, 371);
  assert.ok('webVfgHidden' in page.video.dataset);
  await reply(await capture(12), 4500, 12);
  await reply(await capture(13), 7500, 13);
  const latePacket = await capture(14);

  page.video.isConnected = false;
  const replacement = page.addVideo();
  page.render(520);
  assert.ok(!('webVfgHidden' in page.video.dataset));

  for (let index = 0; index < 10; index++) page.frame(index, replacement, 530 + index * 1000 / 30);
  page.render(1100);
  assert.equal(player.nextElementSibling, replacement);
  assert.equal(replacement.callbacks.size, 1);
  const beforeOldFrame = page.copies.length;
  page.frame(25, page.video);
  assert.equal(page.copies.length, beforeOldFrame);
  assert.equal(upload.sent.filter(packet => typeof packet === 'string').length, 1);
  assert.equal(page.outputVideo.srcObject, stream);
  assert.deepEqual(page.sockets, [upload, output]);

  page.render(1101);
  const first = await capture(10, replacement, 1101);
  assert.ok(timestamp(first) < timestamp(latePacket));
  assert.equal(new DataView(first).getUint32(0, true) & 1, 1);
  await reply(latePacket, 10500, 14);
  await reply(first, 13500, 20);

  await reply(await capture(11, replacement, 1134), 15000, 21);

  page.presentOutput(6000, 1135);
  assert.ok(!('webVfgHidden' in replacement.dataset));
  page.presentOutput(15000, 1136);
  assert.ok('webVfgHidden' in replacement.dataset);

  const sourceRect = replacement.getBoundingClientRect.bind(replacement);
  const overlayRect = player.getBoundingClientRect.bind(player);
  let scroll = 0, overlayMeasurable = true;
  const scaledRect = ({ left, top, width, height }) => {
    const x = 20 + left * 1.25;
    const y = 30 - scroll + top * 1.25;
    return { left: x, top: y, width: width * 1.25, height: height * 1.25,
      right: x + width * 1.25, bottom: y + height * 1.25 };
  };
  replacement.getBoundingClientRect = () => ({ ...sourceRect(), top: 200 - scroll, bottom: 560 - scroll });
  player.getBoundingClientRect = () => scaledRect(overlayMeasurable ? overlayRect() : { left: 0, top: 0, width: 0, height: 0 });
  for (const [i, offset] of [30, 90, 180].entries()) {
    scroll = offset;
    page.window.dispatchEvent(new Event('scroll'));
    page.render(1140 + i * 4);
    const { left, top, width, height } = replacement.getBoundingClientRect();
    const actual = player.getBoundingClientRect();
    assert.deepEqual([actual.left, actual.top, actual.width, actual.height], [left + (width - height) / 2, top, height, height]);
  }
  overlayMeasurable = false;
  page.window.dispatchEvent(new Event('scroll'));
  page.render(1152);
  assert.ok(!('webVfgHidden' in replacement.dataset));
  overlayMeasurable = true;
  page.window.dispatchEvent(new Event('scroll'));
  page.render(1156);
  assert.equal(player.getBoundingClientRect().top, replacement.getBoundingClientRect().top);

  replacement.dispatchEvent(new Event('waiting'));
  assert.ok(!('webVfgHidden' in replacement.dataset));
  assert.ok(page.sockets.every(socket => socket.readyState === 1));
  replacement.dispatchEvent(new Event('playing'));
  const resumed = await capture(12, replacement, 1167);
  assert.equal(new DataView(resumed).getUint32(0, true) & 1, 1);
  await reply(resumed, 18000, 22);
  replacement.paused = true;
  replacement.dispatchEvent(new Event('pause'));
  const resized = page.addVideo(3, 4);
  page.render(1700);
  for (let index = 0; index < 10; index++) page.frame(index, resized, 1701 + index * 1000 / 30);
  page.render(2250);
  assert.equal(player.nextElementSibling, resized);
  assert.deepEqual(JSON.parse(upload.sent.at(-1)), { type: 'configure', output: 'midpoint-v1', gapReferenceV1: true, width: 4, height: 4, generation: 2 });
  await replyConfiguration(upload, output);
  await flush();
  assert.notEqual(page.outputVideo.srcObject, stream);
  output.onclose({ code: 1006 });
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
  assert.ok(!('webVfgHidden' in resized.dataset));
}

{
  const page = fixture();
  const { connected } = startPage(page);
  await configurePage(page);
  await connected;
  page.video.isConnected = false;
  page.render(520);
  page.render(10520);
  assert.ok(page.sockets.every(socket => socket.readyState === 1));
  page.render(10521);
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
}

const stalled = fixture();
const stalledSession = startPage(stalled);
const stalledSockets = await configurePage(stalled);
await stalledSession.connected;
stalled.frame(10);
stalled.frame(11);
stalled.copies[1]();
await flush();
stalled.timeout();
assert.match(stalled.document.documentElement.dataset.webVfgLastStatus, /读取视频帧超时/);
stalled.copies[0]();
await flush();
assert.equal(uploaded(stalledSockets.upload).length, 0);
assert.ok(stalled.sockets.every(socket => socket.readyState === 3));

for (const locale of ['zh-CN', 'en-US']) {
  const page = fixture('granted', { fps: 30, locale });
  const { session, connected } = startPage(page, undefined, 'compact');
  page.render();
  assert.equal(page.panel.textContent, '30 → — FPS');
  const { upload, output } = await configurePage(page);
  await connected;
  const diagnostics = () => upload.sent.filter(data => typeof data === 'string')
    .map(data => JSON.parse(data)).filter(packet => packet.type === 'profile');
  assert.deepEqual(diagnostics(), []);
  let tick = 0;
  async function frames(start, end, chooseOutputs = () => true) {
    for (let index = start; index <= end; index++) {
      page.frame(index);
      const at = index * 1000 / 30;
      page.render(at);
      const finishCopy = page.copies.at(-1);
      finishCopy();
      await flush();
      const input = uploaded(upload).at(-1);
      upload.receive({ accepted: timestamp(input) });
      const fragment = fragmentFor(input, tick, 0);
      const count = 1 + new DataView(fragment).getUint32(32, true);
      output.receive(fragment);
      await flush();
      for (let i = 0; i < count; i++, tick += 1500) {
        if (chooseOutputs(index, i)) page.presentOutput(tick, at + i * 1000 / 60);
      }
      if (index === start) page.render(at + 1000 / 60);
    }
    page.render(end * 1000 / 30 + 1000 / 60);
  }
  await frames(10, 40);
  assert.equal(page.panel.textContent, '30 → 60 FPS');
  await frames(41, 70, (index, i) => i === 1 || index <= 57);
  assert.equal(page.panel.textContent, '30 → 47 FPS');
  assert.deepEqual(diagnostics(), []);
  const fallbackAt = 70 * 1000 / 30 + 200;
  page.render(fallbackAt);
  assert.equal(page.panel.textContent, '30 → — FPS');
  page.video.paused = true;
  page.video.dispatchEvent(new Event('pause'));
  assert.equal(page.panel.styles.get('display'), 'none');
  page.render(fallbackAt + 16);
  assert.equal(page.panel.styles.get('display'), 'none');
  page.video.paused = false;
  page.video.dispatchEvent(new Event('playing'));
  page.render(fallbackAt + 32);
  assert.equal(page.panel.textContent, '30 → — FPS');
  assert.equal(page.panel.styles.get('display'), 'block');
  page.document.hidden = true;
  page.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(page.panel.styles.get('display'), 'none');
  page.document.hidden = false;
  page.video.seeking = true;
  page.video.dispatchEvent(new Event('seeking'));
  page.render(fallbackAt + 50);
  assert.equal(page.panel.styles.get('display'), 'none');
  page.video.seeking = false;
  page.video.dispatchEvent(new Event('seeked'));
  for (let index = 80; index < 90; index++) page.frame(index);
  page.render();
  assert.equal(page.panel.textContent, '30 → — FPS');

  session.setStatsMode('detailed');
  assert.equal(page.panel.dataset.webVfgStats, 'detailed');
  assert.match(page.panel.textContent, locale === 'zh-CN' ? /正在收集/ : /Collecting stats/);
  assert.deepEqual(diagnostics(), [{ type: 'profile', enabled: true }]);
  session.setStatsMode('compact');
  assert.deepEqual(diagnostics().map(packet => packet.enabled), [true, false]);
  session.setStatsMode('off');
  assert.equal(page.panel, undefined);
  assert.deepEqual(diagnostics().map(packet => packet.enabled), [true, false]);
  session.stop();
}

// Detailed CUDA statistics use matched event samples and exclude completion-only groups.
for (const locale of ['zh-CN', 'en-US']) {
  const zh = locale === 'zh-CN';
  const page = fixture('granted', { locale });
  const { session, connected } = startPage(page, undefined, 'detailed');
  const { upload, output } = await configurePage(page);
  await connected;
  const vfg = zh ? 'VFG 流耗时' : 'VFG stream time';
  const encode = zh ? '转色至编码完成' : 'Conversion to encode completion';
  let tick = 0;
  async function reply(index, at, packetId, encodeMs) {
    page.frame(index, page.video, at);
    page.copies.pop()();
    await flush();
    const input = uploaded(upload).at(-1);
    upload.receive({ accepted: timestamp(input) });
    const packet = fragmentFor(input, tick);
    const header = new DataView(packet);
    header.setFloat64(12, at + 1005, true);
    header.setFloat64(20, at + 1003, true);
    header.setUint32(28, packetId, true);
    header.setFloat32(36, 99, true); // CPU submission, not the CUDA event duration.
    header.setFloat32(40, encodeMs, true);
    page.advance(8);
    output.receive(packet);
    await flush();
    const pictures = 1 + header.getUint32(32, true);
    for (let picture = 0; picture < pictures; picture++, tick += 1500) page.presentOutput(tick, at + 8 + picture);
  }
  const stats = () => page.panel.innerText;
  await reply(10, 200, 1, 0);
  output.receive({ sendTrace: [[1, 0, 99, 2, 0, null, null], [99, 0, 99, 2, 0, null, 200]] });
  page.render(1200);
  assert.ok(stats().includes(vfg + '\n—'), stats());
  assert.ok(stats().includes(encode + '\n—'), stats());
  await reply(11, 1210, 2, 8);
  await reply(12, 1227, 3, 11);
  output.receive({ sendTrace: [[2, 0, 99, 2, 0, null, null], [3, 0, 99, 2, 0, null, 3.5]] });
  page.render(2240);
  assert.ok(stats().includes(vfg + '\n3.5\n(1)*'), stats());
  assert.ok(stats().includes(encode + '\n11.0\n(2)*'), stats());
  const lines = stats().split('\n');
  const headings = zh ? ['读回与上行', '本机处理', '下行与回显'] :
    ['Readback and upload', 'Local processing', 'Download and playback'];
  assert.deepEqual(lines.filter(line => headings.includes(line)), headings);
  assert.ok(stats().includes(zh ? '接纳等待' : 'Admission wait'), stats());
  assert.ok(stats().includes(zh ? '提交 → 预计呈现' : 'Submit → expected display'), stats());
  assert.ok(stats().includes('≈3.0'), stats());
  assert.ok(stats().includes(zh ? '— 无样本 · ≈ 时钟估算' : '— no samples · ≈ clock estimate'), stats());
  session.stop();
}

// Observe the two rates and two counts independently, including damaged ordinal sequences.
for (const locale of ['zh-CN', 'en-US']) for (const mode of ['compact', 'detailed']) {
  const zh = locale === 'zh-CN';
  const page = fixture('granted', { locale });
  const { session, connected } = startPage(page, undefined, 'off');
  const { upload, output } = await configurePage(page);
  await connected;
  page.render();
  let at = 200, index = 10, tick = 0, ordinal = 15;
  async function append() {
    page.frame(index++, page.video, at - 10);
    page.copies.pop()();
    await flush();
    const packet = uploaded(upload).at(-1);
    upload.receive({ accepted: timestamp(packet) });
    output.receive(fragmentFor(packet, tick, index));
    await flush();
  }
  function present(number) {
    page.presentOutput(tick, at, number);
    tick += 1500;
  }
  function check(submitted, callbacks, drops, misses, issue) {
    page.render(at);
    if (mode === 'compact') {
      assert.equal(page.panel.innerText, '60 → ' + Math.round(submitted ?? callbacks) + ' FPS');
    } else {
      const labels = zh ? ['合成提交', '有效回调', 'Chrome 丢帧', '回调漏采'] :
        ['Compositor submissions', 'Valid callbacks', 'Chrome drops', 'Output misses'];
      const values = [submitted?.toFixed(1), callbacks.toFixed(1), drops, misses];
      const lines = page.panel.innerText.split('\n');
      const basis = submitted === undefined ? (zh ? '（有效回调）' : ' (valid callbacks)') :
        (zh ? '（合成提交）' : ' (compositor)');
      assert.match(lines[0], zh ? /^原视频 4×4 · 60\.0 FPS$/ : /^Source 4×4 · 60\.0 FPS$/);
      assert.equal(lines[1], (zh ? '→ 增强 ' : '→ Enhanced ') + (submitted ?? callbacks).toFixed(1) + ' FPS' + basis);
      if (issue) assert.match(lines[2], issue);
      else assert.match(lines[2], zh ? /^近 / : /^Last /);
      labels.forEach((label, i) => assert.ok(lines.includes(label + ' ' + (values[i] ?? '—')), page.panel.innerText));
    }
  }
  await append();
  present(ordinal);
  if (mode === 'compact') {
    page.video.getVideoPlaybackQuality = page.outputVideo.getVideoPlaybackQuality = () => assert.fail('quality read');
  }
  session.setStatsMode(mode);
  page.render(at);
  at += 1250;
  await append();
  page.presentOutput(999999, at - 1, ++ordinal); // unmatched
  page.outputVideo.paused = true;
  present(++ordinal); // filtered
  page.outputVideo.paused = false;
  present(ordinal += 3);
  page.outputVideo.droppedVideoFrames = 3;
  page.video.droppedVideoFrames = 7;
  check(4, 0.8, 3, 2); // five submissions, one valid callback, two skipped ordinals

  for (const bad of [undefined, 0, NaN, -1, 4.5, 'repeat', 'backwards']) {
    at += 1000;
    await append();
    present(bad === 'repeat' ? ordinal : bad === 'backwards' ? ordinal - 1 : bad);
    present(ordinal += 100);
    const issue = typeof bad === 'string' ? (zh ? /呈现序号重复或倒退/ : /sequence numbers repeated or went backwards/) :
      (zh ? /呈现序号缺失或无效/ : /sequence numbers are missing or invalid/);
    check(undefined, 2, 0, undefined, issue);
    at += 1000;
    await append();
    present(++ordinal);
    present(++ordinal);
    check(2, 2, 0, 0);
  }
  // The last observation in the window is missing. Require a fresh baseline at
  // the next window boundary, even if the first new ordinal is much larger.
  at += 1000;
  await append();
  present(++ordinal);
  present(undefined);
  check(undefined, 2, 0, undefined, zh ? /呈现序号缺失或无效/ : /sequence numbers are missing or invalid/);
  at += 1000;
  await append();
  present(ordinal += 100);
  present(++ordinal);
  check(undefined, 2, 0, undefined, zh ? /缺少可靠的呈现序号基准/ : /No presentation sequence baseline/);
  at += 1000;
  await append();
  present(ordinal += 2);
  present(++ordinal);
  check(3, 2, 0, 1);
  delete page.video.getVideoPlaybackQuality;
  delete page.outputVideo.getVideoPlaybackQuality;
  const { counters } = page.report();
  assert.equal(counters.outputUnmatched, 1);
  assert.equal(counters.outputFiltered, 1);
  assert.equal(counters.outputCallbackMisses, 3);
  session.stop();
}

// Each gap must be decided from previously sent pixels, even if buffers were recycled.
for (const fps of [30, 60]) {
  for (const cut of [false, true]) {
    const page = fixture('granted', { fps });
    const { session, connected } = startPage(page, undefined, 'detailed');
    const { upload, output } = await configurePage(page);
    await connected;
    page.render();
    let tick = 0;
    for (const index of [10, 11, 12, 13, 14, 15, 17, 19, 22]) {
      page.frame(index);
      page.copyTargets.at(-1).fill(index >= 17 && cut ? 200 : 40);
      page.copies.at(-1)();
      await flush();
      const packet = uploaded(upload).at(-1);
      const reset = index === 10 || index === 19 || index === 22 || (index === 17 && cut);
      assert.equal(new DataView(packet).getUint32(0, true), reset ? 3 : 2);
      assert.ok(Math.abs(timestamp(packet) - index / fps) < 1e-8);
      upload.receive({ accepted: timestamp(packet) });
      const fragment = fragmentFor(packet, tick, index);
      const duration = reset ? 1500 : (index === 17 ? 90000 : 45000) / fps;
      new DataView(fragment).setUint32(52, duration, true);
      output.receive(fragment);
      await flush();
      for (let i = 0; i < (reset ? 1 : 2); i++, tick += duration) page.presentOutput(tick, index * 1000 / fps);
    }
    const { counters, profile, recent } = page.report();
    assert.equal(counters.captureGaps, 3);
    assert.equal(counters.bridgedGaps, cut ? 0 : 1);
    assert.equal(counters.callbackMisses, 4);
    assert.equal(counters.sourcePtsGaps, 3);
    assert.equal(counters.singleGroups, cut ? 4 : 3);
    assert.equal(counters.doubleGroups, cut ? 5 : 6);
    assert.equal(counters.received, counters.appendedSynthetic);
    assert.equal(counters.appended, counters.drawn);
    assert.equal(counters.outputPtsGaps, 0);
    assert.equal(recent.pendingFragments + recent.pendingAdmissions + recent.pendingReplies, 0);
    const gap = profile.capture[6];
    assert.equal(gap.bridged, !cut);
    assert.ok(gap.acceptedAt >= gap.sentAt);
    for (const rows of [profile.transport, profile.appends, profile.mse]) {
      assert.ok(rows.every(row => row.generation === gap.generation && row.epoch === gap.epoch));
    }
    const pts = profile.mse.filter(row => row.sourceId === gap.sourceId).map(row => Math.round(row.pts * fps / 1000));
    assert.deepEqual(pts, cut ? [17] : [16, 17]);
    assert.equal(profile.transport[6].count, cut ? 1 : 2);
    assert.equal(profile.appends[6].count, cut ? 1 : 2);
    session.stop();
  }
}

// Only one shortened recovery per fully qualified 60 fps bridge.
{
  const page = fixture();
  function repeat({ fps = 60, steps = 3, width = 1280, height = 720, firstCut, cut, jitter, switchFormat,
    distance = 2, periods = 2, split, switchRate, newScene } = {}) {
    const pair = page.framePairing();
    const data = new Uint8Array(12 + width * height * 1.5);
    const period = 1000 / fps;
    let previous, pts = 0, presented = 0;
    function send(duration = 1, advance = 1, flags = 2) {
      pts += duration * period;
      presented += advance;
      const input = { pts, presented };
      previous = pair(previous, input, period, data.buffer, 12, flags, width, height);
      return input;
    }
    for (let i = 0; i < 6; i++) send();
    if (firstCut) data.fill(255, 12);
    assert.equal(send(2, 2).bridged, !firstCut);
    if (split) previous = undefined;
    if (newScene) data.fill(255, 12);
    for (let i = 0; i < steps; i++) send(switchRate ? 2 : jitter && !i ? 1.1 : 1, 1, switchFormat && !i ? 8 : 2);
    if (cut) data.fill(newScene ? 0 : 255, 12 + width * height);
    const next = send(periods, distance);
    for (let i = 0; i < 3; i++) send();
    const third = send(2, 2);
    return [!!next.bridged, !!third.bridged];
  }
  for (const options of [{}, { steps: 4 }, { fps: 59.94 }, { width: 720, height: 1280 }, { newScene: true }]) {
    assert.deepEqual(repeat(options), [true, false]);
  }
  assert.deepEqual(repeat({ steps: 5 }), [true, true]);
  for (const options of [{ steps: 0 }, { steps: 2 }, { fps: 30 }, { width: 1920 }, { height: 722 },
    { firstCut: true }, { cut: true }, { newScene: true, cut: true }, { jitter: true }, { switchFormat: true }, { switchRate: true },
    { distance: 3 }, { periods: 1.95 }, { periods: 2.05 }, { split: true }]) {
    assert.deepEqual(repeat(options), [false, false], JSON.stringify(options));
  }
}

// A reset must invalidate even a mature scene signature. A malformed reply still restores the original video.
for (const pause of [false, true]) {
  const page = fixture('granted', { fps: 30 });
  const { connected } = startPage(page);
  const { upload, output } = await configurePage(page);
  await connected;
  page.render();
  for (let index = 10; index <= 15; index++) {
    page.frame(index);
    page.copies.at(-1)();
    await flush();
    const input = uploaded(upload).at(-1);
    upload.receive({ accepted: timestamp(input) });
    output.receive(fragmentFor(input, index === 10 ? 0 : (index - 10) * 3000 - 1500));
    await flush();
  }
  page.presentOutput(13500, 510, 11);
  assert.ok('webVfgHidden' in page.video.dataset);
  if (pause) {
    page.video.paused = true;
    page.video.dispatchEvent(new Event('pause'));
    page.video.paused = false;
    page.video.dispatchEvent(new Event('playing'));
  }
  page.frame(17);
  page.copies.at(-1)();
  await flush();
  const packet = uploaded(upload).at(-1);
  assert.equal(new DataView(packet).getUint32(0, true) & 1, Number(pause));
  assert.equal(page.report().profile, undefined);
  const invalid = fragmentFor(packet, 18000, 0);
  new DataView(invalid).setUint32(32, pause ? 1 : 0, true);
  output.receive(invalid);
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
  assert.ok(!('webVfgHidden' in page.video.dataset));
}

{
  const page = fixture();
  function gap({ flags = 2, fps = 60, steps = 5, jitter = 0, distance = 2, periods = 2,
    nextFlags = flags, chromaCut = false } = {}) {
    const pair = page.framePairing();
    const data = new Uint8Array(12 + 64);
    const period = 1000 / fps;
    let previous;
    for (let i = 0; i <= steps; i++) {
      const input = { presented: i, pts: (i + (i === 3 ? jitter : 0)) * period };
      previous = pair(previous, input, period, data.buffer, 12, flags, 4, 4);
    }
    const next = { presented: steps + distance, pts: (steps + periods) * period };
    if (chromaCut) data.fill(255, 12 + 16);
    pair(previous, next, period, data.buffer, 12, nextFlags, 4, 4);
    return next;
  }
  for (const flags of [0, 2, 8, 2 | 32 | 128, 8 | 32 | 64 | 256]) assert.ok(gap({ flags }).bridged);
  for (const fps of [29.97, 59.94]) assert.ok(gap({ fps }).bridged);
  for (const options of [{ steps: 4 }, { jitter: .15 }, { fps: 25 }, { fps: 50 }, { distance: 3 },
    { distance: 1 }, { periods: 1.89 }, { periods: 2.11 }, { nextFlags: 0 }, { nextFlags: 2 | 64 },
    { chromaCut: true }, { flags: 8, chromaCut: true }, { flags: 8 | 32 | 128, chromaCut: true }]) {
    assert.equal(gap(options).previous, undefined, JSON.stringify(options));
  }
}

for (const mode of ['compact', 'detailed']) {
  const page = fixture('granted', { fps: 60, locale: 'zh-CN' });
  const { session, connected } = startPage(page, undefined, mode);
  const { upload, output } = await configurePage(page);
  await connected;
  page.render();
  let tick = 0, ordinal = 0;
  for (let index = 10; index <= 70; index++) {
    const at = 1200 + (index - 10) * 1000 / 60;
    page.frame(index, page.video, at);
    page.copies.at(-1)();
    await flush();
    const packet = uploaded(upload).at(-1);
    upload.receive({ accepted: timestamp(packet) });
    const fragment = fragmentFor(packet, tick, index);
    const duration = index === 10 ? 1500 : 750;
    new DataView(fragment).setUint32(52, duration, true);
    output.receive(fragment);
    await flush();
    for (let i = 0; i < (index === 10 ? 1 : 2); i++, tick += duration) {
      if (++ordinal % 6 !== 2) page.presentOutput(tick, at + i, ordinal);
    }
    if (index === 10) page.render(at + 1);
  }
  page.render(2201);
  if (mode === 'compact') {
    assert.equal(page.panel.innerText, '60 → 120 FPS');
    session.stop();
    continue;
  }
  for (const label of ['源回调 60.0', '上行 60.0 → Host 接纳 60.0 组/秒', '收到插帧 60.0',
    '生成轨已写入 120.0', '合成提交 120.0', '有效回调 100.0', '回调漏采 20']) assert.ok(page.panel.innerText.includes(label), label);
  const { counters } = page.report();
  assert.match(page.panel.innerText, /插帧超时 0/);
  assert.match(page.panel.innerText, /目标预留 [0-9]+ ms/);
  assert.match(page.panel.innerText, /回包 → 原帧写完/);
  assert.match(page.panel.innerText, /提交 → 预计呈现/);
  assert.equal(counters.outputCallbackMisses, 20);
  assert.equal(counters.outputPtsGaps, 20);
  assert.equal(counters.appendedSynthetic, 60);
  assert.equal(counters.drawnSynthetic, 40);
  page.presentOutput(tick + 5, 2210, ++ordinal);
  assert.equal(page.report().counters.outputUnmatched, 1);
  page.outputVideo.droppedVideoFrames = 2;
  assert.equal(page.report().recent.counts.droppedVideoFrames, 2);
  for (let second = 1; second <= 11; second++) page.render(2201 + second * 1000);
  const { recent } = page.report();
  assert.equal(recent.until - recent.from, 10000);
  assert.equal(recent.counts.received, 0);
  session.setStatsMode('compact');
  assert.equal(page.report().recent, undefined);
  session.stop();
}

{
  const page = fixture('granted', { fps: 30 });
  const { session, connected } = startPage(page, undefined, 'detailed');
  const { upload, output } = await configurePage(page);
  await connected;
  page.render();
  page.frame(10);
  page.copies[0]();
  await flush();
  const first = uploaded(upload)[0];
  output.receive(fragmentFor(first, 0, 10));
  upload.receive({ accepted: timestamp(first) });
  await flush();
  page.outputVideo.paused = true;
  page.presentOutput(0, 340, 1);
  page.frame(11);
  upload.bufferedAmount = 100;
  page.copies[1]();
  await flush();
  page.advance(50);
  page.frame(13, page.video, 420, 13);
  const { counters, profile } = page.report();
  assert.equal(counters.outputFiltered, 1);
  assert.equal(counters.sourcePtsGaps, 1);
  assert.equal(counters.callbackMisses, 0);
  assert.equal(counters.expiredDrops, 1);
  const stats = profile.blocking.socketBackpressureDrops;
  assert.equal(stats.expired, 1);
  assert.ok(stats.maxMs >= 50 && stats.totalMs === stats.maxMs);
  assert.equal(page.copies.length, 2);
  assert.equal(page.openFrames, 1);
  session.stop();
  await flush();
  assert.equal(page.openFrames, 0);
}

// An approval for a specific cadence must not survive new limits or a sample reset.
for (const change of ['limit', 'resize', 'cadence', 'rate']) {
  const page = fixture();
  const { session, connected } = startPage(page);
  const { upload } = await configurePage(page);
  await connected;
  page.frame(10);
  if (change === 'limit') session.setLimits({ ...connection.limits, frameRate: 30 });
  if (change === 'resize') page.video.videoWidth = 1922;
  if (change === 'cadence') page.video.dispatchEvent(new Event('resize'));
  if (change === 'rate') page.frame(10.5, page.video, 175, 12);
  page.copies[0]();
  await flush();
  assert.equal(uploaded(upload).length, 0, change);
  assert.equal(page.openFrames, 0, change);
  assert.equal(upload.readyState, change === 'cadence' ? 1 : 3, change);
  session.stop();
}

// Off/compact use counters only. A new profiling window must not include
// already appended packets, and stopping it must release its samples.
{
  const page = fixture();
  const { session, connected } = startPage(page, undefined, 'compact');
  const { upload, output } = await configurePage(page);
  await connected;
  page.render();
  let reads = 0;
  Object.defineProperty(page.video, 'currentTime', { get() { reads++; return .25; } });
  async function append(index, tick) {
    page.frame(index);
    page.copies.at(-1)();
    await flush();
    const packet = uploaded(upload).at(-1);
    upload.receive({ accepted: timestamp(packet) });
    output.receive(fragmentFor(packet, tick, index));
    await flush();
  }
  await append(10, 0);
  page.presentOutput(0, 180, 1);
  assert.equal(reads, 0);
  assert.deepEqual(page.report().samples, []);
  await append(11, 1500);
  page.outputVideo.dispatchEvent(new Event('webvfg-profile'));
  page.presentOutput(1500, 200, 2);
  page.presentOutput(3000, 210, 3);
  assert.equal(reads, 0);
  await append(12, 4500);
  page.presentOutput(4500, 220, 4);
  assert.equal(reads, 1);
  assert.equal(page.report().samples[0][2], 1);
  assert.equal(page.report().profile.mse.length, 1);
  page.outputVideo.dispatchEvent(new Event('webvfg-profile-stop'));
  assert.deepEqual(page.report().samples, []);
  page.outputVideo.dispatchEvent(new Event('webvfg-profile'));
  page.presentOutput(6000, 230, 5);
  assert.equal(reads, 1);
  assert.equal(page.report().counters.drawn, 5);
  assert.equal(page.report().profile.mse.length, 0);
  assert.deepEqual(page.report().samples, []);
  session.stop();
}

// The ordinal is measured before filtering, even when a frame cannot be read.
for (const locale of ['zh-CN', 'en-US']) {
  const page = fixture('granted', { locale, fps: 30, onWrap: () => page.advance(2) });
  const { session, connected } = startPage(page, undefined, 'detailed');
  const { upload } = await configurePage(page);
  await connected;
  page.frame(10, page.video, 340, 11, 3);
  page.video.readyState = 1;
  page.frame(11);
  page.video.readyState = 2;
  page.frame(13);
  page.copies[1]();
  page.copies[0]();
  await flush();
  assert.equal(uploaded(upload).length, 2);
  page.video.droppedVideoFrames = 3;
  page.outputVideo.droppedVideoFrames = 1;
  page.render(1300);
  const { counters, recent, profile } = page.report();
  assert.equal(counters.callbackMisses, 1);
  assert.equal(counters.sourceFiltered, 1);
  assert.equal(recent.counts.sourceDroppedVideoFrames, 3);
  assert.equal(recent.counts.droppedVideoFrames, 1);
  assert.equal(recent.counts.sourceSubmitted, 4);
  assert.equal(recent.captureCoverage, .5);
  assert.equal(recent.sourceCallbackFps, 3);
  assert.equal(profile.source.length, 3);
  assert.equal(profile.source[0].dispatchMs, 3);
  assert.equal(profile.source[0].syncMs, 2);
  assert.match(page.panel.innerText, /原视频丢帧 3|Source drops 3/);
  assert.match(page.panel.innerText, /取帧覆盖率 50.0%|Capture coverage 50.0%/);
  assert.match(page.panel.innerText, /源合成提交 4.0|Source submissions 4.0/);
  assert.doesNotMatch(page.panel.innerText, /源回调调度延迟|取帧同步耗时|重复时间戳|门槛过滤/);
  page.video.dispatchEvent(new Event('seeking'));
  page.frame(900, page.video, 1350);
  assert.equal(page.report().counters.callbackMisses, 1);
  assert.equal(page.report().recent.counts.sourceGateFiltered, 1);
  page.frame(901, page.video, 1400, NaN);
  page.render(2300);
  assert.equal(page.report().recent.captureCoverage, null);
  assert.doesNotMatch(page.panel.innerText, /NaN/);
  assert.match(page.panel.innerText, /源合成提交 —|Source submissions —/);
  session.stop();
}

// Validate every NV12 byte, including the UV plane, for aligned and odd word counts.
for (const [width, height] of [[1280, 720], [854, 478], [4, 4]]) {
  const page = fixture('granted', { width, height });
  const { session, connected } = startPage(page);
  const { upload } = await configurePage(page);
  await connected;
  const size = width * height * 3 / 2;
  const samples = [1, 2].map(seed => Uint8Array.from({ length: size }, (_, i) => (i * 37 + seed) & 255));
  for (const [i, pixels] of samples.entries()) {
    page.frame(10 + i);
    assert.ok(isSharedArrayBuffer(page.copyTargets[i].buffer));
    page.copyTargets[i].set(pixels);
  }
  page.copies[1]();
  await flush();
  assert.equal(uploaded(upload).length, 0);
  page.copies[0]();
  await flush();
  assert.equal(uploaded(upload).length, 2);
  for (const [i, packet] of uploaded(upload).entries()) {
    assert.equal(new DataView(packet).getUint32(0, true), i ? 2 : 3);
    assert.ok(Math.abs(timestamp(packet) - (10 + i) / 60) < 1e-6);
    assert.deepEqual(new Uint8Array(packet, 12), samples[i]);
  }
  session.stop();
  assert.equal(page.openFrames, 0);
}

{
  const observers = [];
  class PerformanceObserver {
    static supportedEntryTypes = ['longtask'];
    constructor(callback) { this.callback = callback; }
    observe({ type }) { assert.equal(type, 'longtask'); observers.push(this); }
    disconnect() { this.closed = true; }
  }
  const page = fixture('granted', { PerformanceObserver });
  const { session, connected } = startPage(page, undefined, 'compact');
  await configurePage(page);
  await connected;
  assert.equal(observers.length, 0);
  session.setStatsMode('detailed');
  page.frame(10, page.video, 200);
  page.frame(14, page.video, 220, 15, 100);
  const tasks = Array.from({ length: 1201 }, (_, i) => ({ startTime: i * 60, duration: 55 }));
  observers[0].callback({ getEntries: () => tasks });
  const { source, longTasks } = page.report().profile;
  assert.equal(longTasks.length, 1200);
  assert.deepEqual(longTasks[0], [60, 55]);
  assert.equal(sourceTaskOverlap(source, undefined), undefined);
  const [gap] = sourceCallbackGaps(source, [[240, 50], [290, 50]]);
  assert.equal(gap.entryGapMs, 120);
  assert.equal(gap.previousSyncMs, source[0].syncMs);
  assert.equal(gap.dispatchMs, 100);
  assert.equal(gap.longTasks, 2);
  assert.equal(sourceCallbackGaps(source)[0].longTasks, null);
  assert.equal(sourceCallbackGaps(source, [])[0].longTasks, 0);
  assert.equal(sourceCallbackGaps([source[0], { ...source[1], presented: source[0].presented + 1 }]).length, 0);
  const legacy = source.map(({ dispatchMs, ...row }) => row);
  assert.equal(sourceCallbackGaps(legacy, [])[0].entryGapMs, null);
  assert.equal(sourceTaskOverlap(legacy, []), undefined);
  assert.deepEqual(sourceTaskOverlap(source, [[240, 50], [290, 50]]),
    { gaps: 1, misses: 3, overlappingGaps: 1, overlappingMisses: 3 });
  assert.equal(sourceTaskOverlap(source, [[150, 50], [320, 50]]).overlappingMisses, 0);
  for (const key of ['epoch', 'generation']) {
    assert.equal(sourceTaskOverlap([source[0], { ...source[1], [key]: 99 }], longTasks).misses, 0);
  }
  session.setStatsMode('off');
  assert.ok(observers[0].closed);
  session.setStatsMode('detailed');
  assert.deepEqual(page.report().profile.longTasks, []);
  session.stop();
  assert.ok(observers[1].closed);
  page.copies.forEach(resolve => resolve());
  await flush();
  assert.equal(page.openFrames, 0);
}

{
  class PerformanceObserver {
    static supportedEntryTypes = ['longtask'];
    observe() { throw Error('not available'); }
  }
  const page = fixture('granted', { PerformanceObserver });
  const { session, connected } = startPage(page, undefined, 'detailed');
  await configurePage(page);
  await connected;
  assert.equal(page.report().profile.longTasks, undefined);
  session.stop();
}

// Full and stalled shared probes cannot race with a second slot or poison a new epoch.
for (const result of ['success', 'failure', 'seek']) {
  const page = fixture('granted', { fps: 30 });
  const { session, connected } = startPage(page);
  const { upload, output } = await configurePage(page);
  await connected;
  const shared = i => isSharedArrayBuffer(page.copyTargets[i].buffer);
  page.frame(10, page.video, 400);
  page.frame(11, page.video, 401);
  page.copies[0](new Error('transient'));
  await flush();
  assert.ok(!shared(2));
  page.copies[2]();
  page.copies[1]();
  await flush();
  page.frame(12, page.video, 2400);
  assert.ok(!shared(3));
  page.copies[3]();
  await flush();
  for (const packet of uploaded(upload)) upload.receive({ accepted: timestamp(packet) });
  page.frame(13, page.video, 2401);
  page.frame(14, page.video, 2402);
  assert.ok(shared(4) && !shared(5));
  if (result === 'seek') page.video.dispatchEvent(new Event('seeking'));
  page.copies[5]();
  page.copies[4](result === 'success' ? undefined : new Error('no shared buffer'));
  await flush();
  if (result === 'failure') {
    assert.ok(!shared(6));
    page.copies[6]();
    await flush();
  }
  if (result === 'seek') {
    assert.equal(uploaded(upload).length, 3);
    for (let i = 15; i < 24; i++) page.frame(i, page.video, 2500 + i);
  }
  page.frame(24, page.video, 5500);
  assert.equal(shared(page.copies.length - 1), result !== 'failure');
  page.copies.at(-1)();
  await flush();
  assert.equal(page.report().counters.asyncNv12Probes, result === 'seek' ? 2 : 1);
  if (result === 'failure') {
    page.video.videoWidth = 6;
    page.frame(25, page.video, 5600);
    await replyConfiguration(upload, output);
    page.frame(26, page.video, 5700);
    assert.ok(shared(page.copies.length - 1));
    page.copies.at(-1)();
    await flush();
  }
  session.stop();
  assert.equal(page.openFrames, 0);
}

// A duplicate while both copies are busy must split the pair at acquisition, not at send.
for (const fps of [30, 60]) {
  const page = fixture('granted', { fps });
  const { session, connected } = startPage(page, { ...connection.limits, frameRate: fps }, 'detailed');
  const { upload, output } = await configurePage(page);
  await connected;
  let tick = 0;
  for (let i = 10; i <= 15; i++) {
    page.frame(i);
    page.copies.at(-1)();
    await flush();
    const packet = uploaded(upload).at(-1);
    upload.receive({ accepted: timestamp(packet) });
    output.receive(fragmentFor(packet, tick, i));
    tick += i === 10 ? 1500 : 3000;
    await flush();
  }
  page.frame(16);
  page.frame(17);
  page.frame(17, page.video, 18 * 1000 / fps, 19);
  page.frame(19);
  page.copies[7]();
  page.copies[6]();
  await flush();
  page.copies[8]();
  await flush();
  assert.deepEqual(uploaded(upload).slice(-3).map(p => new DataView(p).getUint32(0, true)), [2, 2, 3]);
  const { counters } = page.report();
  assert.equal(counters.sourceDuplicatePts, 1);
  assert.equal(counters.callbackMisses, 0);
  assert.equal(counters.bridgedGaps, 0);
  assert.equal(counters.sourceGateFiltered, 0);
  page.frame(19, page.video, 20 * 1000 / fps, 20);
  page.frame(19, page.video, 21 * 1000 / fps, 21);
  assert.equal(page.report().counters.sourceGateFiltered, 1);
  const epoch = page.report().epoch;
  page.frame(0, page.video, 22 * 1000 / fps, 1);
  assert.ok(page.report().epoch > epoch);
  for (let i = 1; i < 10; i++) page.frame(i, page.video, (22 + i) * 1000 / fps);
  assert.equal(page.copies.length, 10);
  page.copies.at(-1)();
  await flush();
  assert.equal(new DataView(uploaded(upload).at(-1)).getUint32(0, true), 3);
  session.stop();
  assert.equal(page.openFrames, 0);
}

// Compare the rolling upper median against a full sort, including a backlog and a resize.
{
  const page = fixture('granted', { fps: 30 });
  const { session, connected } = startPage(page);
  const { upload, output } = await configurePage(page);
  await connected;
  const deltas = [];
  let index = 10;
  for (let i = 0; i < 48; i++) {
    const step = 1 + (i * 7 % 5);
    index += step;
    page.frame(index, page.video, index * 1000 / 30, 11 + i);
    if (i) deltas.push(step * 1000 / 30);
    if (deltas.length > 17) deltas.shift();
    if (i % 4 === 3) {
      const median = [...deltas].sort((a, b) => a - b)[deltas.length >> 1];
      assert.ok(Math.abs(page.report().nominalSourceFps - 1000 / median) < 1e-6);
    }
  }
  assert.equal(page.openFrames, 3);
  page.video.videoWidth = 6;
  page.frame(index + 1, page.video, (index + 1) * 1000 / 30, 59);
  await replyConfiguration(upload, output);
  assert.equal(page.report().nominalSourceFps, null);
  session.stop();
  for (const finish of page.copies) finish();
  await flush();
  assert.equal(page.openFrames, 0);
}

// Only an explicitly supplied historical player can receive the old synthetic packet.
function replayPacket(packet, tick, historical) {
  if (!historical) return fragmentFor(packet, tick);
  const bytes = new ArrayBuffer(57), header = new DataView(bytes);
  header.setUint32(32, (new DataView(packet).getUint32(0, true) & 1) ? 1 : 2, true);
  header.setUint32(48, tick, true);
  header.setUint32(52, 1500, true);
  return bytes;
}

// Replay the same ten seconds through the production capture and packet paths.
async function sourceRecovery(player, scenario) {
  const fps = 30;
  const page = fixture('granted', { width: 1280, height: 720, fps, player, presentWrites: true });
  const { session, connected } = startPage(page, undefined, 'detailed');
  const historical = !player.includes('function midpointOutput(');
  const { upload, output } = await configurePage(page, { historical });
  await connected;
  await flush();
  let tick = 0, last = -1, packet;
  upload.send = data => { if (typeof data !== 'string') packet = data; };
  for (let i = 0; i < 300; i++) {
    const inject = i % fps === 15;
    if (scenario === 'lost' && inject) continue;
    const index = i + 10 - Number(scenario === 'duplicate' && inject);
    page.frame(index, page.video, (i + 10) * 1000 / fps, i + 11);
    page.render();
    while (page.copies.length) {
      const shared = isSharedArrayBuffer(page.copyTargets.pop().buffer);
      const fail = shared && (scenario === 'unsupported' || (i === 15 && scenario === 'once'));
      page.copyOptions.pop();
      page.copies.pop()(fail ? new Error('Simulated shared copy failure') : undefined);
      await flush();
    }
    if (!packet) continue;
    assert.ok(timestamp(packet) > last);
    assert.ok(Math.abs(timestamp(packet) - index / fps) < 1e-6);
    last = timestamp(packet);
    upload.receive({ accepted: last });
    const fragment = replayPacket(packet, tick, historical);
    tick += (Number(!historical) + new DataView(fragment).getUint32(32, true)) * 1500;
    output.receive(fragment);
    packet = undefined;
    await flush();
  }
  const { counters: c, recent } = page.report();
  assert.equal(recent.pendingAdmissions + recent.pendingReplies + recent.pendingFragments, 0);
  assert.equal(c.accepted, c.sent);
  assert.equal(c.queueDrops, 0);
  assert.equal(c.received, historical ? c.appended : c.appendedSynthetic);
  assert.equal(page.openFrames, 0);
  session.stop();
  return { callbacks: c.sourceCallbacks, misses: c.callbackMisses, sent: c.sent, pictures: c.appended,
    shared: c.asyncNv12Readbacks, failures: c.asyncNv12Fallbacks, bridged: c.bridgedGaps };
}

if (process.argv[2] === '--source-ab') {
  const baseline = await readFile(process.argv[3], 'utf8');
  for (const scenario of ['duplicate', 'lost', 'once', 'unsupported']) {
    const before = await sourceRecovery(baseline, scenario);
    const after = await sourceRecovery(script, scenario);
    console.log(JSON.stringify({ scenario, before, after }));
    assert.equal(after.callbacks, scenario === 'lost' ? 290 : 300);
    assert.equal(after.misses, scenario === 'lost' ? 10 : 0);
    assert.equal(after.sent, ['duplicate', 'lost'].includes(scenario) ? 290 : 300);
    if (scenario === 'duplicate') {
      assert.equal(after.bridged, 0);
      assert.equal(after.pictures, 569);
    }
    if (scenario === 'once') assert.equal(after.shared, 240);
    if (scenario === 'unsupported') assert.equal(after.failures, 2);
  }
}

// Optional offline A/B. Time the synchronous source callbacks only, outside the simulated clock.
if (process.argv[2] === '--capture-ab') {
  const baseline = await readFile(process.argv[3], 'utf8');
  const quantiles = values => {
    values.sort((a, b) => a - b);
    return [.5, .95, .99].map(p => +values[Math.ceil(p * values.length) - 1].toFixed(2));
  };
  for (const fps of [30, 60]) {
    for (const variant of ['A', 'B', 'B', 'A']) {
      let wrapAt, packet, tick = 0, ordinal = 0;
      const page = fixture('granted', { width: 1280, height: 720, fps, player: variant === 'A' ? baseline : script,
        onWrap: () => { wrapAt = performance.now(); } });
      const { session, connected } = startPage(page);
      const historical = variant === 'A' && !baseline.includes('function midpointOutput(');
      const { upload, output } = await configurePage(page, { historical });
      await connected;
      page.render();
      upload.send = data => { if (typeof data !== 'string') packet = data; };
      const sync = [], wrap = [];
      for (let i = 0; i < 6000; i++) {
        const start = performance.now();
        page.frame(i + 10);
        const elapsed = performance.now() - start;
        if (i >= 1000) {
          sync.push(elapsed * 1000);
          wrap.push((wrapAt - start) * 1000);
        }
        page.copies.pop()();
        page.copyTargets.pop();
        page.copyOptions.pop();
        await flush();
        assert.equal(packet.byteLength, 12 + 1280 * 720 * 1.5);
        assert.ok(Math.abs(timestamp(packet) - (i + 10) / fps) < 1e-6);
        upload.receive({ accepted: timestamp(packet) });
        const fragment = replayPacket(packet, tick, historical);
        const duration = i === 0 ? 1500 : 45000 / fps;
        new DataView(fragment).setUint32(52, duration, true);
        output.receive(fragment);
        await flush();
        for (let j = 0; j < (i === 0 ? 1 : 2); j++, tick += duration) {
          page.presentOutput(tick, (i + 10 + j / 2) * 1000 / fps, ++ordinal);
        }
      }
      const { counters } = page.report();
      assert.equal(counters.accepted, 6000);
      assert.equal(counters.queueDrops, 0);
      assert.equal(counters.drawn, 11999);
      assert.equal(page.openFrames, 0);
      console.log(JSON.stringify({ fps, variant, callbacks: page.video.callbacks.size,
        untilWrapUs: quantiles(wrap), syncUs: quantiles(sync), accepted: counters.accepted, drawn: counters.drawn }));
      session.stop();
    }
  }
}

console.log('Dual WebSocket handshake, loopback gating, single source callback, YUV capabilities, stage counters, gap pairing, ordered NV12 readback, slow track, player replacement, reconfiguration, video stats, seek, and shutdown passed.');
