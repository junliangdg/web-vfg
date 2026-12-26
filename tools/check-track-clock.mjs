import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
const player = readFileSync(process.argv[2] ?? 'chrome-extension/frame-player.js', 'utf8');
const source = player.slice(player.indexOf('  function midpointOutput('), player.indexOf('  function start(video, connection)'));
let now = 0, releases = 0, displayed = 0, held = 0, peak = 0, last = -1, maxSkew = 0;
const timers = new Map();
function later(fn, ms) { timers.set(fn, now + ms); return fn; }
class Frame {
  constructor(_, { timestamp }) { this.timestamp = timestamp; this.displayWidth = 1920; this.displayHeight = 1080; held++; }
  close() { assert.ok(!this.closed); this.closed = true; held--; }
}
const video = { width: 1920, height: 1080, getVideoPlaybackQuality: () => ({}), async play() {}, pause() {},
  requestVideoFrameCallback(fn) { this.present = fn; }, cancelVideoFrameCallback() {} };
const start = runInNewContext(source + '\nmidpointOutput', {
  performance: { now: () => now }, frameGroupLimit: 8, VideoFrame: Frame, MediaStream: class {},
  setTimeout: later, clearTimeout: fn => timers.delete(fn), EncodedVideoChunk: class { constructor(c) { Object.assign(this, c); } },
  VideoDecoder: class {
    constructor({ output }) { this.output = output; }
    configure() {}
    decode(chunk) { later(() => this.output(new Frame(null, chunk)), 2 + displayed % 5); }
    close() {}
  },
  MediaStreamTrackGenerator: class {
    writable = { getWriter: () => ({ async abort() {}, async write(frame) {
      const ts = frame.timestamp;
      assert.ok(ts > last);
      last = ts;
      later(() => video.present(now, { mediaTime: ts / 1e6 }), 2);
    } }) };
    stop() {}
  }
});
async function until(end) {
  while (timers.size) {
    const [fn, due] = [...timers].sort((a,b) => a[1] - b[1])[0];
    if (due > end) break;
    now = due;
    timers.delete(fn);
    fn();
    await Promise.resolve();
  }
  now = end;
}
const out = start(video, { mime: 'video/mp4; codecs="hvc1.1.6.L156.90"', width: 1920, height: 1080 },
  (at, meta, entry) => {
    assert.ok(entry);
    displayed++;
    if (displayed > 300) maxSkew = Math.max(maxSkew, Math.abs(at - entry.pts - entry.targetLeadMs - 2));
  }, assert.fail, assert.fail, () => releases++);
const count = 60 * 60 * 30;
for (let i = 0; i < count; i++) {
  const pts = 1000 * i / 60;
  await until(pts + 4 + i % 3);
  const entries = [{ pts, duration: i ? 750 : 1500, tick: i ? i * 1500 + 750 : 0 }];
  if (i) entries.unshift({ pts: pts - 1000 / 120, duration: 750, tick: i * 1500 });
  out.append(new Uint8Array([0,0,1,64,1]), entries, new Frame(null, { timestamp: Math.round(1000 * pts) }), { now: pts, pts });
  peak = Math.max(peak, out.pendingFragments);
}
await until(now + 200);
assert.equal(displayed, count * 2 - 1);
assert.equal(releases, count);
assert.equal(out.quality().missed, 0);
assert.ok(maxSkew < 2);
out.dispose();
assert.equal(held, 0);
assert.equal(timers.size, 0);
console.log({ releases, displayed, peak, maxSkew, held });
