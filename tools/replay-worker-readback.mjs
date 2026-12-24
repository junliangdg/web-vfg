// Replay observed callback and packet-ready times without starting Chrome or the Host.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fixture, startPage, flush } from './frame-player-fixture.mjs';
import { sourceCallbackGaps } from './source-task-overlap.mjs';

async function replay(run, fps) {
  // Use small dummy pixels. This checks the actual ordering/credit path, not pixel similarity or transport speed.
  const page = fixture('granted', { presentWrites: true, fps, frame: { format: 'RGBA' } });
  const { session, connected } = startPage(page, undefined, 'detailed');
  const [up] = page.sockets;
  up.open();
  const [, down] = page.sockets;
  down.open();
  assert.equal(JSON.parse(up.sent[0]).output, 'midpoint-v1');
  down.receive({ inputWidth: 4, inputHeight: 4, width: 4, height: 4, generation: 1,
    pixelFormat: 'hevc-midpoint-v1', annexB: true, mime: 'video/mp4; codecs="hvc1.1.6.L156.90"',
    asyncUplink: true, nv12: true, i420Input: true, yuvColorV1: true, returnDiagnostics: true });
  await connected;
  await flush();
  const events = [];
  const first = run.rows[0];
  const done = new Map();
  for (const row of run.rows) {
    events.push({ at: row.begin, row });
    events.push({ at: row.ready, row, finish: true });
  }
  let clock = 0, tick = 0, last = -1;
  const packets = [];
  up.send = packet => { if (typeof packet !== 'string') packets.push(packet); };
  for (const { at, row, finish } of events.sort((a,b) => a.at - b.at)) {
    if (!finish) {
      const index = 10 + Math.round((row.pts - first.pts) * fps);
      page.frame(index, page.video, row.now, 11 + row.id - first.id, at - row.now);
      assert.equal(page.copies.length, 1);
      done.set(row.id, page.copies.pop());
    } else {
      page.advance(at - clock);
      done.get(row.id)();
      done.delete(row.id);
      await flush();
    }
    clock = at;
    while (packets.length) {
      const header = new DataView(packets.shift());
      const pts = header.getFloat64(4, true);
      assert.ok(pts > last);
      const count = header.getUint32(0, true) & 1 ? 1 : 2;
      const duration = count === 1 ? 1500 : Math.round((pts - last) * 45000);
      up.receive({ accepted: pts });
      const reply = new ArrayBuffer(count > 1 ? 62 : 56), view = new DataView(reply);
      if (count > 1) new Uint8Array(reply, 56).set([0,0,0,1,64,1]);
      view.setUint32(32, count - 1, true);
      view.setUint32(48, tick, true);
      view.setUint32(52, duration, true);
      tick += duration * count;
      last = pts;
      down.receive(reply);
      await flush();
    }
  }
  const { counters, recent, profile } = page.report();
  assert.equal(done.size + page.openFrames + recent.pendingAdmissions + recent.pendingReplies + recent.pendingFragments, 0);
  assert.equal(counters.sourceCallbacks, run.callbacks);
  assert.equal(counters.callbackMisses, run.missed);
  assert.equal(counters.sent, run.completed);
  assert.equal(counters.accepted, counters.sent);
  assert.equal(counters.queueDrops, 0);
  assert.equal(counters.received, counters.appendedSynthetic);
  session.stop();
  return profile.capture.map(row => row.sentAt - row.at);
}

const quantiles = values => {
  values.sort((a,b) => a-b);
  return [.95,.99].map(p => +values[Math.ceil(values.length * p) - 1].toFixed(2));
};
const paths = process.argv.slice(2);
assert.ok(paths.length, 'Usage: node tools/replay-worker-readback.mjs <report.json> [...]');
for (const path of paths) {
  const { config: { fps, seconds, packOnly }, done, runs, equality } = JSON.parse(await readFile(path, 'utf8'));
  assert.ok(done && (packOnly || equality.rgba));
  // Check one sampled byte per common PTS in addition to the full preflight pixel comparison.
  const bytes = new Map();
  for (const run of runs) {
    if (!packOnly) assert.equal(equality[run.format], true);
    else assert.equal(run.format, 'native');
    for (const row of run.rows) {
      if (row.ready === undefined) continue;
      const key = run.format + '/' + row.pts;
      if (bytes.has(key)) assert.equal(bytes.get(key), row.sample, key);
      bytes.set(key, row.sample);
    }
  }
  for (const [key, samples] of Object.entries(Object.groupBy(runs, run => [run.format, run.busy, packOnly ? (run.words ? 'words' : 'set') : run.useWorker].join('/')))) {
    assert.equal(samples.length, 2);
    const rows = samples.flatMap(run => run.rows.filter(row => row.ready !== undefined));
    const sync = rows.map(row => row.sync + (row.pack ?? 0));
    const ready = rows.map(row => row.ready - row.begin);
    const gaps = samples.flatMap(run => sourceCallbackGaps(run.rows.map(row => ({
      presented: row.id, at: row.now, dispatchMs: row.begin - row.now, syncMs: row.sync,
    }))));
    const ages = [];
    // NV12 did not include the production waiting slot in the Chrome microbenchmark.
    if (samples[0].format === 'rgba') {
      for (const sample of samples) {
        assert.equal(sample.waiting, 0);
        ages.push(...await replay(sample, fps));
      }
    }
    console.log(JSON.stringify({ fps, key, callbacks: samples.map(r => r.callbacks),
      missed: samples.map(r => r.missed), gapIntervals: gaps.length,
      ...(gaps.length && { gapEntryMs: quantiles(gaps.map(row => row.entryGapMs)),
        gapDispatchMs: quantiles(gaps.map(row => row.dispatchMs)), previousSyncMs: quantiles(gaps.map(row => row.previousSyncMs)) }),
      callbacksPerMediaSecond: samples.reduce((sum,r) => sum + r.callbacks, 0) / (samples.length * seconds),
      completed: rows.length, sync: quantiles(sync), ready: quantiles(ready),
      ...(packOnly && { beforePack: quantiles(rows.map(row => row.ready - row.begin - row.pack)),
        pack: quantiles(rows.map(row => row.pack)), waiting: samples.map(r => r.waiting),
        dropped: samples.map(r => r.dropped), totalMainMs: samples.map(r => r.totalMainMs) }),
      ...(ages.length && { sent: ages.length, ageAtSend: quantiles(ages), withinFrame: ages.filter(ms => ms <= 1000 / fps).length,
        withinQueueAge: ages.filter(ms => ms <= Math.min(40, 1500 / fps)).length }) }));
  }
}
