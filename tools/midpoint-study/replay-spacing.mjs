import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const root = 'build/midpoint/';
const read = path => readFileSync(root + path, 'utf8');
const inside = w => w.pts >= 5500 && w.pts < 14500;
function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a,b) => a - b);
  return [.5, .95, .99, 1].map(p => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
}

// Reuse a steady window's clock origin, without assuming that the first
// recorded input was the start of playback. Earlier groups warm the estimator.
function clockOrigin(p) {
  const writes = p.writes.filter(inside);
  const leads = new Map(p.mse.map(m => [m.tick, m.targetLeadMs]));
  // The earlier implementation reported the current decoder budget at
  // callback time. The new one reports the frame's target at write time.
  for (const lead of [w => leads.get(w.tick), w => p.decodes.findLast(d => d.ready <= w.at).delay]) {
    const origins = writes.map(w => w.due - w.pts - lead(w)).filter(Number.isFinite);
    const origin = origins.sort((a,b) => a - b)[origins.length >> 1];
    if (origins.filter(x => Math.abs(x - origin) < .01).length >= .95 * writes.length) return origin;
  }
  assert.fail('Ambiguous playback clock');
}

async function replay(run, side, blocks) {
  const p = run.finish.report.profile;
  const [width,height] = run.start.size;
  const source = read(side + '/frame-player.js');
  const program = source.slice(source.indexOf('  function midpointOutput('), source.indexOf('  function start(video, connection)'));
  const origin = clockOrigin(p);
  const writes = [], missed = [], releases = [], timers = new Map();
  let now = 0, live = 0, tick = 0, idx = 0, last = -Infinity;
  const busy = blocks ? p.capture.map(c => [c.sentAt - c.packMs - c.portSendMs, c.sentAt]) : [];
  function schedule(fn, at) { timers.set(fn, at); return fn; }
  function timer(fn, ms) {
    let at = now + ms;
    for (const [start,end] of busy) if (start <= at && at < end) at = end;
    return schedule(fn, at);
  }
  class Frame {
    constructor(_, {timestamp}) {
      Object.assign(this, {timestamp, displayWidth: width, displayHeight: height, colorSpace: {}});
      live++;
    }
    close() { assert.ok(!this.closed); this.closed = true; live--; }
  }
  const decoder = new Map(p.decodes.map(d => [d.ts, d]));
  const start = runInNewContext(program + '\nmidpointOutput', {
    frameGroupLimit: 8, performance: { now: () => now }, setTimeout: timer, clearTimeout: fn => timers.delete(fn),
    VideoFrame: Frame, MediaStream: class {}, EncodedVideoChunk: class { constructor(c) { Object.assign(this, c); } },
    VideoDecoder: class {
      constructor({output}) { this.output = output; }
      configure() {}
      close() {}
      decode(c) {
        const d = decoder.get(c.timestamp);
        assert.ok(d && d.ready >= now && Math.abs(now - d.submitted) < .01);
        schedule(() => this.output(new Frame(null, c)), d.ready);
      }
    },
    MediaStreamTrackGenerator: class {
      writable = { getWriter: () => ({ async abort() {}, async write(frame) {
        video.cb(now, {mediaTime: frame.timestamp / 1e6});
      } }) };
      stop() {}
    }
  });
  const video = {width, height, requestVideoFrameCallback(fn) { this.cb = fn; },
    cancelVideoFrameCallback() {}, async play() {}, pause() {}, getVideoPlaybackQuality: () => ({}) };
  const output = start(video, {width, height, mime: 'video/mp4; codecs="hvc1.1.6.L156.90"'},
    (_,meta,e) => assert.ok(e), assert.fail, (key, row) => {
      if (key === 'writes') {
        assert.ok(row.ts > last);
        last = row.ts;
        writes.push(row);
      }
      if (key === 'timeouts') missed.push(row);
    }, g => releases.push(g.entries.at(-1).sourceId));

  const groups = p.transport.filter(t => t.pts >= 3000 && t.pts < 14700);
  assert.ok(groups[0].pts < 3500 && groups.at(-1).pts >= 14500);
  const captures = new Map(p.capture.map(c => [c.sourceId, c]));
  const intervals = [];
  let previous;
  for (const t of groups) {
    const c = captures.get(t.sourceId);
    const {pts,sourceId} = t;
    const paired = previous && t.count === 2;
    const elapsed = pts - previous?.pts;
    const duration = paired ? Math.round(elapsed * 45) : 1500;
    const interval = 1000 / run.sourceFps;
    const entries = [];
    const entry = (pts,synthetic) => ({pts,synthetic, tick, duration, profileWindow: 1, capturedAt: c.at, sourceId});
    let d;
    if (paired) {
      entries.push(entry((previous.pts + pts) / 2, true));
      d = decoder.get(Math.round(entries[0].pts * 1000));
      assert.ok(d && d.anchor === pts);
      tick += duration;
    }
    entries.push(entry(pts, false));
    tick += duration;
    const input = {pts, now: pts + origin, bridged: c.bridged, previous: { period: interval }};
    if (previous && width * height >= 3840 * 2160 && interval < 22)
      input.gapAdvance = paired ? 0 : Math.min(16, Math.max(0, (elapsed - interval / 2) / 2));
    schedule(() => output.append(new Uint8Array([0,0,1,64,1]), entries,
      new Frame(null, {timestamp: Math.round(pts * 1000)}), input), d?.submitted ?? t.at);
    previous = t;
  }
  const events = [...timers].sort((a,b) => a[1] - b[1]);
  timers.clear();
  while (idx < events.length || timers.size) {
    const next = [...timers].sort((a,b) => a[1] - b[1])[0];
    const [fn,at] = !next || events[idx]?.[1] <= next[1] ? events[idx++] : next;
    timers.delete(fn);
    assert.ok(at >= now);
    now = at;
    fn();
    await Promise.resolve();
  }
  assert.deepEqual(releases, groups.map(g => g.sourceId));
  const peak = output.quality().queuePeak;
  output.dispose();
  assert.equal(live, 0);
  const w = writes.filter(inside);
  const inFlight = groups.filter(inside).map(g => {
    const sent = captures.get(g.sourceId).sentAt;
    return 1 + writes.filter(a => !a.synthetic && a.sourceId < g.sourceId && a.at > sent).length;
  });
  for (let i = 1; i < w.length; i++) intervals.push(w[i].at - w[i-1].at);
  assert.ok(Math.min(...intervals) >= 6.49);
  assert.ok(Math.max(...inFlight) <= 8);
  assert.deepEqual(w.filter(x => !x.synthetic).map(x => x.sourceId), groups.filter(inside).map(x => x.sourceId));
  return { count: w.length, missed: missed.filter(inside).length, peak, credits: Math.max(...inFlight),
    phase: stats(w.map(x => x.at - x.pts - origin)), gap: stats(intervals), over30: intervals.filter(x => x > 30).length,
    toWrite: stats(w.map(x => x.at - x.capturedAt)) };
}

for (const name of process.argv.slice(2)) {
  const run = JSON.parse(read(name + '/run.json'));
  for (const blocks of [false, true]) {
    const rows = {};
    for (const side of ['prior','early','production']) rows[side] = await replay(run, side, blocks);
    if (run.sourceFps !== 60 || run.start.size[0] !== 3840) assert.deepEqual(rows.prior, rows.production);
    console.log(JSON.stringify({name, blocks, ...rows}));
  }
}
