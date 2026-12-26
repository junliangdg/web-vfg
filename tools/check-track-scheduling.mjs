import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as drain } from 'node:timers/promises';

const frames = [], decoders = [], writes = [];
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

const video = { requestVideoFrameCallback() {}, cancelVideoFrameCallback() {}, async play() {},
  getVideoPlaybackQuality: () => ({}), pause() {} };

const timers = new Map();

function advance(ms) {
  now += ms;
  for (const [fn, time] of timers) if (time <= now) { timers.delete(fn); fn(); }
}

async function finishWrite() { writes.at(-1).resolve(); await drain(); }

// A decoded frame can report a newer timestamp than its frame callback.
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
const schedule = runInNewContext(player.slice(player.indexOf('  function midpointOutput('),
  player.indexOf('  function start(video, connection)')) + '\nmidpointOutput', {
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

const pair = runInNewContext(player.slice(player.indexOf('  function framePairing('),
  player.indexOf('  function midpointOutput(')) + '\nframePairing()', { i420InputFlag: 8 });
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
