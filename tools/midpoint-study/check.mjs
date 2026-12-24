import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as drain } from 'node:timers/promises';

const source = readFileSync(new URL('output.js', import.meta.url), 'utf8');
const frames = [], decoders = [], writes = [], credits = [], errors = [];
let now = 0;
class Frame {
  constructor(_, { timestamp }) { this.timestamp = timestamp; frames.push(this); }
  close() { this.closed = true; }
}
class Decoder {
  constructor(callbacks) { Object.assign(this, callbacks); decoders.push(this); }
  configure() {}
  decode(chunk) { this.chunk = chunk; }
  close() { this.state = 'closed'; }
}
class Track {
  writable = { getWriter: () => ({
    write(frame) {
      return new Promise((resolve, reject) => writes.push({ frame, resolve, reject }));
    },
    async abort() {}
  }) };
  stop() { this.stopped = true; }
}
const start = runInNewContext(source + '\nmidpointOutput', {
  performance: { now: () => now }, frameGroupLimit: 8, VideoFrame: Frame, VideoDecoder: Decoder,
  EncodedVideoChunk: class { constructor(init) { Object.assign(this, init); } },
  MediaStreamTrackGenerator: Track, MediaStream: class {}, setTimeout, clearTimeout
});
const video = { requestVideoFrameCallback() {}, cancelVideoFrameCallback() {}, async play() {},
  getVideoPlaybackQuality: () => ({}), pause() {} };
const session = start(video, { mime: 'video/mp4; codecs="hvc1.1.6.L156.90"' }, () => {},
  e => { errors.push(e); session.dispose(); }, () => {}, g => credits.push(g));
function append(tick, pts, pair = false) {
  const original = { frame: new Frame(null, { timestamp: pts * 1000 }), close() { this.frame.close(); } };
  const entries = pair ? [{ tick, pts: pts - 16, duration: 1500 }] : [];
  entries.push({ tick: tick + entries.length * 1500, pts, duration: 1500 });
  session.append(new Uint8Array([0, 0, 1, 64]), entries, original, { pts, now: now - 125 });
}
append(0, 100);
append(1500, 133, true);
assert.equal(session.pendingFragments, 2);
assert.equal(writes.length, 1);
assert.equal(decoders[0].chunk.timestamp, 117000);
session.reset();
assert.equal(session.pendingFragments, 0);
assert.equal(decoders[0].state, 'closed');
const stale = new Frame(null, decoders[0].chunk);
decoders[0].output(stale);
assert.ok(stale.closed);
append(4500, 200);
writes[0].resolve();
await drain();
assert.equal(credits.length, 0);
assert.equal(writes[1].frame.timestamp, 200000);
writes[1].resolve();
await drain();
assert.equal(credits.length, 1);
// Late decode drops the midpoint only. The second entry still owns the credit.
now += 50;
append(6000, 233, true);
assert.equal(session.quality().missed, 1);
decoders[1].output(new Frame(null, decoders[1].chunk));
assert.equal(writes[2].frame.timestamp, 233000);
writes[2].reject(Error('simulated failure'));
await drain();
assert.equal(errors[0].message, 'simulated failure');
assert.equal(credits.length, 1);
assert.equal(session.quality().held, 0);
assert.ok(frames.every(frame => frame.closed));
assert.equal(video.srcObject, null);
console.log('Midpoint reset, stale decoder/write, late frame, credit and write failure checks passed.');

// Replay the cold-start race without a wall clock. The first HEVC reply
// already arrived 42 ms after its due time. Its decoder callback needs 23 ms.
const timers = new Map();
const candidate = runInNewContext(source.replace('const adaptive = false;', 'const adaptive = true;') + '\nmidpointOutput', {
  performance: { now: () => now }, frameGroupLimit: 8, VideoFrame: Frame, VideoDecoder: Decoder,
  EncodedVideoChunk: class { constructor(init) { Object.assign(this, init); } },
  MediaStreamTrackGenerator: Track, MediaStream: class {},
  setTimeout(fn, delay) { timers.set(fn, now + delay); return fn; },
  clearTimeout(fn) { timers.delete(fn); }
});
function advance(ms) {
  now += ms;
  for (const [fn, time] of timers) if (time <= now) { timers.delete(fn); fn(); }
}
const presented = [];
const track = candidate({ ...video, requestVideoFrameCallback(fn) { this.next = fn; video.next = fn; } },
  { mime: 'video/mp4; codecs="hvc1.1.6.L156.90"' }, (_, __, entry) => presented.push(entry),
  assert.fail, () => {}, () => {});
const push = (tick, pts, pair, bridged = false) => {
  const entries = pair ? [{ pts: pts - 16, tick, duration: 1500 }] : [];
  entries.push({ pts, tick: tick + entries.length * 1500, duration: 1500 });
  const frame = new Frame(null, { timestamp: pts * 1000 });
  track.append(new Uint8Array([0,0,1,64]), entries, { frame, close: () => frame.close() }, { now, pts, bridged });
};
async function finishWrite() { writes.at(-1).resolve(); await drain(); }
now = 0;
push(0, 0, false);
advance(125);
await finishWrite();
advance(58);
push(1500, 32, true);
advance(23);
const decoder = decoders.at(-1);
decoder.output(new Frame(null, decoder.chunk));
assert.equal(writes.at(-1).frame.timestamp, 16000);
assert.equal(track.quality().missed, 0);
await finishWrite();
advance(5);
assert.equal(writes.at(-1).frame.timestamp, 16000);
advance(5);
await finishWrite();
assert.equal(writes.at(-1).frame.timestamp, 32000);
video.next(now, { mediaTime: .032 });
video.next(now, { mediaTime: .032 });
assert.equal(track.quality().repeats, 1);
assert.equal(presented.length, 1);
push(4500, 64, true);
advance(13);
assert.equal(track.quality().missed, 1);
decoder.output(new Frame(null, decoder.chunk));
await finishWrite();
track.reset();
video.next(now, { mediaTime: .064 });
assert.equal(track.quality().staleCallbacks, 1);
assert.equal(presented.length, 1);
assert.equal(track.quality().targetLeadMs, 125);
// All entries carry 1500 ticks. Neither a discontinuity nor a bridged pair
// should switch a fast stream to the 10 ms low-rate catch-up floor.
push(0, 0, false);
advance(190);
await finishWrite();
push(1500, 32, false);
advance(5);
assert.equal(writes.at(-1).frame.timestamp, 32000);
await finishWrite();
push(3000, 64, true, true);
const next = decoders.at(-1);
next.output(new Frame(null, next.chunk));
advance(5);
assert.equal(writes.at(-1).frame.timestamp, 48000);
await finishWrite();
advance(5);
assert.equal(writes.at(-1).frame.timestamp, 64000);
await finishWrite();
track.dispose();
assert.equal(timers.size, 0);
assert.ok(frames.every(frame => frame.closed));
console.log('Adaptive first decode, timeout, duplicate, stale callback and cleanup passed.');

// Exercise the actual generated capture function with the timing mismatch
// observed in phase60. The live candidate did not encounter it on every run.
const player = readFileSync('chrome-extension/frame-player.js', 'utf8');
const captureFunction = player.slice(player.indexOf('    function captureSource('), player.indexOf('    // A full window'));
const submitted = [], failures = [];
const context = {
  enabled: () => true, active: true, sourceAllowed: () => true, output: {}, readbacks: [],
  sourceWidth: 3840, sourceHeight: 2160, video: { readyState: 4, videoWidth: 3840, videoHeight: 2160 },
  previous: { pts: 9633.333 }, counters: { sourceFiltered: 0, captured: 0 }, profile: null,
  VideoFrame: class extends Frame { constructor(el) { super(null, el); } },
  submitFrame: (_, metadata, frame) => { submitted.push([metadata, frame.timestamp]); frame.close(); },
  failEnhancement: reason => failures.push(reason), t: key => key
};
const capture = runInNewContext(captureFunction + '\ncaptureSource', context);
const metadata = { mediaTime: 9.650, presentedFrames: 532 };
context.video.timestamp = 9666667;
capture(10503.2, metadata, 9650, false);
assert.equal(submitted[0][0].mediaTime, 9.666667);
assert.equal(submitted[0][1], 9666667);
assert.equal(metadata.mediaTime, 9.650);
context.video.timestamp = 9633333;
capture(10503.2, metadata, 9650, false);
context.video.timestamp = 9750000;
capture(10503.2, metadata, 9650, false);
assert.equal(submitted.length, 1);
assert.deepEqual(failures, ['frameProtocolMismatch']);
assert.ok(frames.every(frame => frame.closed));
console.log('Backing frame timestamp, stale image and large clock discontinuity checks passed.');

// Run the integrated scheduler with a deterministic clock. A decoder that
// completes after the original was written must still affect the next budget.
const integrated = readFileSync('chrome-extension/frame-player.js', 'utf8');
const schedule = runInNewContext(integrated.slice(integrated.indexOf('  function midpointOutput('),
  integrated.indexOf('  function start(video, connection)')) + '\nmidpointOutput', {
  performance: { now: () => now }, frameGroupLimit: 8, VideoFrame: Frame, VideoDecoder: Decoder,
  EncodedVideoChunk: class { constructor(init) { Object.assign(this, init); } },
  MediaStreamTrackGenerator: Track, MediaStream: class {},
  setTimeout(fn, delay) { timers.set(fn, now + delay); return fn; },
  clearTimeout(fn) { timers.delete(fn); }
});
for (const late of [false, true]) {
  now = 0;
  let completed = 0;
  const output = schedule({ ...video, width: 3840, height: 2160 }, { mime: 'video/mp4; codecs="hvc1.1.6.L156.90"', width: 3840, height: 2160 },
    assert.fail, assert.fail, assert.fail, () => completed++);
  output.append(new Uint8Array(), [{ pts: 0, tick: 0, duration: 1500 }], new Frame(null, { timestamp: 0 }), { now, pts: 0 });
  advance(125);
  await finishWrite();
  for (let i = 1; i <= 9; i++) {
    const pts = i * 64, tick = 1500 + (i - 1) * 3000;
    advance(pts + 70 - now);
    output.append(new Uint8Array([0,0,1,64,1]), [{ pts: pts - 16, tick, duration: 1500 },
      { pts, tick: tick + 1500, duration: 1500 }], new Frame(null, { timestamp: pts * 1000 }), { now, pts });
    const decoder = decoders.at(-1);
    const complete = () => decoder.output(new Frame(null, decoder.chunk));
    if (late && i === 9) {
      advance(56);
      assert.equal(output.quality().missed, 1);
      await finishWrite();
      advance(6);
      complete();
    } else {
      complete();
      advance(39);
      assert.equal(writes.at(-1).frame.timestamp, (pts - 16) * 1000);
      await finishWrite();
      advance(16);
      await finishWrite();
    }
    assert.equal(writes.at(-1).frame.timestamp, pts * 1000);
    assert.equal(completed, i + 1);
    // A late sample changes the next target, never the already written frame.
    assert.equal(output.quality().targetLeadMs, i < 9 || late ? 125 : 124.5);
  }
  const pts = 640;
  output.append(new Uint8Array(), [{ pts, tick: 28500, duration: 1500 }],
    new Frame(null, { timestamp: pts * 1000 }), { now, pts });
  const next = late ? 126 : 124.5;
  advance(pts + next - now - 1);
  assert.equal(completed, 10);
  assert.equal(writes.at(-1).frame.timestamp, 576000);
  advance(1);
  assert.equal(writes.at(-1).frame.timestamp, 640000);
  await finishWrite();
  assert.equal(completed, 11);
  assert.equal(output.quality().targetLeadMs, next);
  output.reset();
  assert.equal(output.quality().targetLeadMs, 125);
  output.dispose();
  assert.equal(timers.size, 0);
  assert.ok(frames.every(frame => frame.closed));
}
console.log('Integrated warmup, ready P95, late decoder sample, slew, credit and reset passed.');

const pair = runInNewContext(integrated.slice(integrated.indexOf('  function framePairing('),
  integrated.indexOf('  function midpointOutput(')) + '\nframePairing()', { i420InputFlag: 8 });
const period = 1000 / 60;
function leadFor(distance, interval = period, width = 3840, previous = { pts: 0, presented: 1, run: 0 }) {
  const input = { pts: distance * interval, presented: distance + 1 };
  pair(previous, input, interval, null, 0, 2, width, 2160);
  return input.gapAdvance;
}
assert.equal(leadFor(1), 0);
assert.equal(leadFor(2), 12.5);
assert.equal(leadFor(3), 16);
assert.equal(leadFor(2, 2 * period), undefined);
assert.equal(leadFor(2, period, 1920), undefined);
assert.equal(leadFor(2, period, 3840, null), undefined);

now = 0;
const fast = schedule(video, { mime: 'video/mp4; codecs="hvc1.1.6.L156.90"', width: 3840, height: 2160 },
  assert.fail, assert.fail, assert.fail, () => {});
function single(pts, tick, gapAdvance) {
  fast.append(new Uint8Array(), [{ pts, tick, duration: 1500 }], new Frame(null, { timestamp: pts * 1000 }),
    { now: pts, pts, gapAdvance });
}
single(0, 0);
advance(125);
await finishWrite();
for (let i = 1; i <= 33; i++) {
  const pts = i * 16;
  fast.append(new Uint8Array([0,0,1,64,1]), [{ pts: pts - 8, tick: i * 1500, duration: 750 },
    { pts, tick: i * 1500 + 750, duration: 750 }], new Frame(null, { timestamp: pts * 1000 }),
    { pts, now: pts, gapAdvance: 0 });
  const d = decoders.at(-1);
  const offset = 125 - Math.max(0, Math.min(12, (i - 9) / 2));
  if (i === 33) {
    // Complete 9 ms after the earlier target but before the original deadline.
    advance(pts - 8 + offset + 9 - now);
    assert.equal(fast.quality().missed, 0);
  }
  d.output(new Frame(null, d.chunk));
  if (i !== 33) advance(pts - 8 + offset - now);
  assert.equal(writes.at(-1).frame.timestamp, (pts - 8) * 1000);
  assert.equal(fast.buffering.leadMs, offset);
  await finishWrite();
  advance(8);
  assert.equal(writes.at(-1).frame.timestamp, pts * 1000);
  await finishWrite();
}
single(560, 51000, 12);
advance(661 - now);
assert.equal(writes.at(-1).frame.timestamp, 560000);
assert.equal(fast.buffering.leadMs, 101);
await finishWrite();
fast.reset();
assert.equal(fast.buffering.leadMs, 125);
fast.dispose();
assert.equal(timers.size, 0);
assert.ok(frames.every(frame => frame.closed));
console.log('4K60 advance, gap bounds, unchanged decode deadline and reset passed.');
