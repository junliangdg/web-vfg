// Replay 720p60 BT.709 limited-range NV12 through frame-player and the real development Host.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { fixture, flush, script, startPage } from './frame-player-fixture.mjs';
import { nativeFixture } from './native-host-fixture.mjs';

const [file, mode, output, seconds = '30', stats = 'detailed', pause = '0', packMode, recording, runIndex, pairing] = process.argv.slice(2);
const fps = 60, width = 1280, height = 720, bytes = width * height * 3 / 2, count = fps * Number(seconds);
if ((packMode && !['set', 'words', 'replay'].includes(packMode)) || !output || !['off', 'auto', 'default', 'toggle'].includes(mode) ||
    (mode === 'toggle' && (count < 360 || stats !== 'detailed')) || !['off', 'detailed'].includes(stats) ||
    !Number.isSafeInteger(count) || count <= 0 || count % fps || !Number.isSafeInteger(Number(pause)) || Number(pause) < 0) {
  throw Error('Usage: node tools/check-vfg-tail.mjs <720p.nv12> off|auto|default|toggle <report.json> [seconds] [detailed|off] [pauseSeconds] [set|words|replay recording.json runIndex baseline|current]');
}
const pixels = await readFile(file);
assert.ok(pixels.length && pixels.length % bytes === 0);
// Replay the same completed NV12 readbacks in source order. The recording's
// id is presentedFrames. The image number comes from the CFR media timestamp.
let frames, fragments;
if (packMode === 'replay') {
  const { config, runs, done } = JSON.parse(await readFile(recording, 'utf8'));
  const run = runs[runIndex];
  assert.ok(done && config.fps === fps && config.seconds === +seconds && run.words && !run.waiting);
  assert.ok(mode === 'off' && !+pause && ['baseline', 'current'].includes(pairing));
  assert.equal(pixels.length, count * bytes);
  assert.equal(run.completed, run.callbacks);
  let due = 0;
  frames = run.rows.map((row, i) => {
    const index = Math.round((row.pts - config.start) * fps);
    assert.ok(index >= 0 && index < count && (!i || row.pts > run.rows[i - 1].pts));
    assert.equal(pixels[index * bytes + 1000], row.sample);
    due = Math.max(due, row.ready - run.rows[0].ready);
    return { index, due, ordinal: 11 + row.id - run.rows[0].id + Math.round((run.rows[0].pts - config.start) * fps) };
  });
  fragments = [];
}
// Optionally time only the synchronous copy in an isolated player fixture.
const packMarker = 'packSharedPixels(packet, inputPrefix, pixels);';
const packTimes = [];
const packCall = packMode === 'set' ? 'new Uint8Array(packet, inputPrefix).set(pixels);' : packMarker;
const measurePack = packMode && !frames;
let player = measurePack ? script.replace(packMarker, 'timePack(() => { ' + packCall + ' });') : script;
if (frames && pairing === 'baseline') {
  player = script.replace('const allowRecovery = bridge', 'const allowRecovery = false && bridge');
  assert.notEqual(player, script);
}
const page = fixture('granted', { width, height, fps, player, timePack(copy) {
  const begin = performance.now();
  copy();
  packTimes.push(performance.now() - begin);
} });
const { host, closed, rpc, socket } = await nativeFixture();
const { session, connected } = startPage(page, undefined, stats);
const groups = [], trace = [];
let up, down, configured, accepted = 0, received = 0, tick = 0, pictures = 0;
async function until(ready) {
  const deadline = performance.now() + 20000;
  while (!ready()) {
    assert.ok(performance.now() < deadline, JSON.stringify({ configured, accepted, received, sent: groups.length }));
    await wait(10);
  }
}
function tail(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const percentile = p => sorted.length ? +sorted[Math.ceil(p * sorted.length) - 1].toFixed(3) : null;
  return { p95: percentile(.95), p99: percentile(.99), max: percentile(1) };
}
try {
  const config = await rpc('start', { width, height, gpuBoost: mode === 'default' ? undefined : mode === 'auto' });
  assert.ok(!config.error && !config.busy, JSON.stringify(config));
  up = socket(config.port, 'frames', config.directTicket);
  await once(up, 'open', { signal: AbortSignal.timeout(10000) });
  down = socket(config.outputPort, 'output', config.outputTicket);
  await once(down, 'open', { signal: AbortSignal.timeout(10000) });
  const [upload] = page.sockets;
  upload.send = data => {
    if (typeof data !== 'string') {
      const header = new DataView(data), flags = header.getUint32(0, true), pts = header.getFloat64(4, true);
      assert.equal(flags & ~1, 2);
      assert.equal(data.byteLength, bytes + 12);
      assert.ok(!groups.length || pts > groups.at(-1).pts);
      groups.push({ pts, reset: !!(flags & 1), sent: performance.now() });
    }
    up.send(data);
  };
  upload.open();
  const outputSocket = page.sockets[1];
  up.onmessage = ({ data }) => {
    const ack = JSON.parse(data), group = groups[accepted++];
    assert.equal(ack.accepted, group.pts);
    group.ackMs = performance.now() - group.sent;
    upload.receive(ack);
  };
  down.onmessage = ({ data }) => {
    if (typeof data === 'string') {
      const message = JSON.parse(data);
      if (message.generation === 1) {
        configured = true;
        fragments?.push(Buffer.from(message.init, 'base64'));
      } else if (message.sendTrace) trace.push(...message.sendTrace);
      else throw Error(data);
      outputSocket.receive(message);
      return;
    }
    const view = new DataView(data), group = groups[received];
    group.rttMs = performance.now() - group.sent;
    group.packet = view.getUint32(28, true);
    group.vfgMs = view.getFloat32(36, true);
    const n = view.getUint32(32, true), duration = view.getUint32(52, true);
    assert.equal(n, group.reset ? 1 : 2);
    assert.equal(view.getUint32(48, true), tick);
    assert.equal(duration, group.reset ? 1500 : Math.round((group.pts - groups[received - 1].pts) * 45000));
    fragments?.push(Buffer.from(data, 56));
    tick += n * duration;
    pictures += n;
    received++;
    outputSocket.receive(data);
  };
  outputSocket.open();
  await connected;
  await until(() => configured);
  let start = performance.now();
  let resumeIndex;
  const changes = [];
  const toggle = async (gpuBoost, sessionId = config.sessionId) => {
    const response = await rpc('gpu-boost', { sessionId, gpuBoost });
    assert.equal(response.sessionId, config.sessionId);
    changes.push(groups.length);
  };
  const inputs = frames?.length ?? count;
  for (let i = 0; i < inputs; i++) {
    if (mode === 'toggle') {
      if (i === count / 6) await toggle(true, 'stale-session');
      if (i === count / 3) await toggle(true);
      if (i === count * 2 / 3) await toggle(false);
    }
    if (Number(pause) && i === count / 2) {
      // Hold the pipe open without changing source PTS, isolating the power transition from seek.
      await wait(Number(pause) * 1000);
      start += Number(pause) * 1000;
      resumeIndex = groups.length;
    }
    const { index, due, ordinal } = frames?.[i] ?? { index: i, due: i * 1000 / fps };
    while (performance.now() < start + due) await wait(1);
    page.frame(index + 10, page.video, undefined, ordinal);
    page.render();
    const offset = index * bytes % pixels.length;
    page.copyTargets.pop().set(pixels.subarray(offset, offset + bytes));
    page.copyOptions.pop();
    page.copies.pop()();
    await flush();
  }
  // Host traces arrive in batches of twelve. Binary packets cover even the final partial batch.
  await until(() => received === groups.length && accepted === received &&
    (stats === 'off' || trace.length === Math.floor(received / 12) * 12));
  await flush();
  const { counters, recent } = page.report();
  assert.equal(counters.captured, inputs);
  assert.equal(counters.accepted, accepted);
  assert.equal(counters.queueDrops, inputs - accepted);
  assert.equal(counters.received, pictures);
  assert.equal(counters.appended, pictures);
  assert.equal(page.openFrames, 0);
  assert.ok(accepted > 1);
  if (accepted === count) assert.equal(pictures, 2 * count - 1);
  if (stats === 'detailed') assert.equal(recent.pendingAdmissions + recent.pendingReplies + recent.pendingFragments, 0);
  for (const [i, row] of trace.entries()) {
    const group = groups[i], details = row[10];
    assert.equal(row[0], group.packet);
    assert.equal(Number.isFinite(details.vfgRunMs), !group.reset);
    assert.equal(Number.isFinite(details.vfgSyncMs), !group.reset);
    if (!group.reset) {
      assert.equal(typeof details.vfgBoostRequested, 'boolean');
      if (mode === 'off' || mode === 'default' || process.env.WEBVFG_DISABLE_GPU_BOOST === '1') {
        assert.equal(details.vfgBoostRequested, false);
      }
    }
  }
  if (mode === 'toggle') {
    const [, enabled, disabled] = changes;
    const boosted = row => row[10].vfgBoostRequested;
    assert.ok(!trace.slice(0, enabled).some(boosted), 'Boost enabled without consent');
    assert.ok(trace.slice(enabled, disabled).some(boosted), 'Toggle test requires a supported GPU on AC power');
    assert.ok(!trace.slice(disabled + fps).some(boosted), 'Boost remained active after disabling');
  }
  const pairs = groups.filter(group => !group.reset);
  if (measurePack) assert.equal(packTimes.length, accepted);
  if (frames) {
    assert.equal(accepted, inputs);
    assert.equal(pictures, 2 * accepted - counters.singleGroups);
    assert.deepEqual(groups.map(group => Math.round(group.pts * fps) - 10), frames.map(row => row.index));
    await writeFile(output + '.mp4', Buffer.concat(fragments), { flag: 'wx' });
  }
  const summary = { mode, stats, count, accepted, pictures, drops: counters.queueDrops,
    packMode, packMs: measurePack ? tail(packTimes) : undefined,
    replay: frames && { runIndex, pairing, bridged: counters.bridgedGaps, single: counters.singleGroups,
      deficitMs: +(1000 * Number(seconds) - tick / 90).toFixed(3), bytes: fragments.reduce((n, b) => n + b.length, 0) },
    pairs: pairs.length, overBudget: pairs.filter(group => group.vfgMs > 1000 / fps).length,
    resumeVfgMs: groups[resumeIndex]?.vfgMs,
    measuredPairs: trace.filter(row => Number.isFinite(row[10].vfgRunMs)).length,
    boostRequested: trace.length ? trace.filter(row => row[10].vfgBoostRequested).length : null,
    vfg: tail(pairs.map(group => group.vfgMs)), run: tail(trace.map(row => row[10].vfgRunMs)),
    cuda: tail(trace.map(row => row[6])), sync: tail(trace.map(row => row[10].vfgSyncMs)),
    ack: tail(groups.map(group => group.ackMs)), rtt: tail(groups.map(group => group.rttMs)) };
  await writeFile(output, JSON.stringify({ summary, counters, timeOrigin: performance.timeOrigin, changes, groups, trace }));
  console.log(JSON.stringify(summary));
} finally {
  session.stop();
  up?.close();
  down?.close();
  host.stdin.end();
  await closed;
}
