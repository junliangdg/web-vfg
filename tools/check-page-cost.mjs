// Replay the real player with a fixed sequence of callbacks. The fixture
// simulates DOM, VideoFrame and transport. These are JS costs, not Chrome FPS.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fixture, flush, script, startPage } from './frame-player-fixture.mjs';

const [baseline, recording, input, outputFile] = process.argv.slice(2);
assert.ok(input, 'Pass baseline frame-player.js, strict.json from --pack, and 720p60 NV12 for the same interval');
const before = await readFile(baseline, 'utf8');
const { runs, config, done } = JSON.parse(await readFile(recording, 'utf8'));
const pixels = await readFile(input);
const size = 1280 * 720 * 1.5;
assert.ok(done && config.fps === 60 && pixels.length === config.seconds * 60 * size);
const p95 = values => +values.sort((a,b) => a-b)[Math.ceil(values.length * .95) - 1].toFixed(3);
const stats = values => ({ totalMs: +values.reduce((a,b) => a+b, 0).toFixed(3), p95Us: p95(values.map(t => t * 1000)) });

async function replay(player, run, mode) {
  const page = fixture('granted', { player, width: 1280, height: 720, fps: 60 });
  const { connected, session } = startPage(page, undefined, mode);
  const [up] = page.sockets;
  up.open();
  const down = page.sockets[1];
  down.open();
  const generated = JSON.parse(up.sent[0]).output === 'midpoint-v1';
  down.receive({ inputWidth: 1280, inputHeight: 720, width: 1280, height: 720, generation: 1,
    pixelFormat: generated ? 'hevc-midpoint-v1' : 'hevc-lossless', annexB: generated, mime: 'video/mp4; codecs="hvc1.1.6.L156.90"',
    asyncUplink: true, nv12: true, init: '', returnDiagnostics: true });
  await connected;
  await flush();
  const calls = { sourceClock: 0, outputClock: 0, dimensions: 0 };
  for (const [video, key] of [[page.video, 'sourceClock'], [page.outputVideo, 'outputClock']]) {
    Object.defineProperty(video, 'currentTime', { get() { calls[key]++; return 0; } });
  }
  for (const key of ['videoWidth', 'videoHeight']) {
    const value = page.video[key];
    Object.defineProperty(page.video, key, { get() { calls.dimensions++; return value; } });
  }
  let packet, tick = 0, previous, ordinal = 0;
  up.send = data => { if (typeof data !== 'string') packet = new DataView(data, 0, 12); };
  const source = [], reply = [], output = [], render = [], sequence = [];
  const first = run.rows[0];
  for (const row of run.rows) {
    const index = Math.round((row.pts - config.start) * 60);
    assert.ok(index >= 0 && (index + 1) * size <= pixels.length);
    let t = performance.now();
    page.frame(10 + index, page.video, row.now, 11 + row.id - first.id, row.begin - row.now);
    source.push(performance.now() - t);
    t = performance.now();
    page.render(row.begin);
    render.push(performance.now() - t);
    const offset = index * size;
    page.copyTargets.pop().set(pixels.subarray(offset, offset + size));
    page.copies.pop()();
    await flush();
    assert.ok(packet);
    const pts = packet.getFloat64(4, true);
    assert.equal(Math.round(pts * 60) - 10, index);
    const count = packet.getUint32(0, true) & 1 ? 1 : 2;
    const duration = count === 1 ? 1500 : Math.round((pts - previous) * 45000);
    packet = undefined;
    sequence.push([index, count, tick]);
    previous = pts;
    up.receive({ accepted: pts });
    const message = new ArrayBuffer(generated ? (count > 1 ? 62 : 56) : 57), header = new DataView(message);
    if (generated && count > 1) new Uint8Array(message, 56).set([0,0,0,1,64,1]);
    header.setUint32(32, count - Number(generated), true);
    header.setUint32(48, tick, true);
    header.setUint32(52, duration, true);
    t = performance.now();
    down.receive(message);
    reply.push(performance.now() - t);
    await flush();
    for (let i = 0; i < count; i++, tick += duration) {
      t = performance.now();
      page.presentOutput(tick, row.ready + i * duration / 90, ++ordinal);
      output.push(performance.now() - t);
    }
  }
  const counts = { ...calls };
  const { counters, samples } = page.report();
  assert.equal(counters.accepted, run.callbacks);
  assert.equal(counters.drawn, counters.appended);
  assert.equal(generated ? counters.appendedSynthetic : counters.appended, counters.received);
  assert.equal(counters.queueDrops + page.openFrames, 0);
  // Only the legacy wire format includes local anchors in received.
  const { received, ...comparable } = counters;
  session.stop();
  return { sequence, counters: comparable, counts, samples: samples.length, source, reply, output, render };
}

const rows = runs.filter(r => r.words);
assert.ok(rows.length && rows.every(r => !r.waiting));
const expected = new Map();
const results = [];
const order = ['A','B','B','A','B','A','A','B'];
for (const mode of ['off', 'compact', 'detailed']) {
  for (const version of order) {
    const times = { source: [], reply: [], output: [], render: [] };
    let samples = 0;
    const calls = {};
    for (const [i, row] of rows.entries()) {
      const result = await replay(version === 'A' ? before : script, row, mode);
      const { sequence, counters } = result;
      if (!expected.has(i)) expected.set(i, { sequence, counters });
      assert.deepEqual({ sequence, counters }, expected.get(i));
      samples += result.samples;
      for (const [key, value] of Object.entries(result.counts)) calls[key] = (calls[key] ?? 0) + value;
      for (const key of Object.keys(times)) times[key].push(...result[key]);
    }
    const stages = Object.fromEntries(Object.entries(times).map(([k, values]) => [k, stats(values)]));
    if (version === 'B') assert.equal(samples, mode === 'detailed' ? times.output.length : 0);
    const result = { mode, version, inputs: times.source.length, outputs: times.output.length, calls, samples, stages };
    results.push(result);
    console.log(JSON.stringify(result));
  }
}
if (outputFile) await writeFile(outputFile, JSON.stringify(results, null, 2), { flag: 'wx' });
