// A: replay observed rVFC arrivals. B: feed prebuffered fMP4 on an independent clock.
// Both run the same player, real Host and GPU. Delay simulated page delivery during the
// original long tasks. This does not measure Chrome decode, append or display performance.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fixture, flush, startPage } from './frame-player-fixture.mjs';
import { nativeFixture } from './native-host-fixture.mjs';
import { CompressedClock } from './compressed-clock.mjs';

const [dir, rate, traceFile, ffmpeg = 'build/sdk-cache/ffmpeg/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe'] =
  process.argv.slice(2).filter(arg => !['--record', '--early'].includes(arg));
const fps = Number(rate), width = 1280, height = 720, bytes = width * height * 3 / 2;
assert.ok(dir && [30, 60].includes(fps) && traceFile, 'Pass decoder report folder, fps and strict.json');
const trace = JSON.parse(await readFile(traceFile, 'utf8'));
const decoded = JSON.parse(await readFile(join(dir, fps + '.json'), 'utf8'));
assert.ok(trace.done && trace.config.fps === fps && trace.tests.strict && decoded.fps === fps);
const { start, seconds } = trace.config;
const reference = decoded.rows.filter(row => row.pts >= start && row.pts < start + seconds);
assert.equal(reference.length, seconds * fps);
const p95 = times => +times.sort((a,b) => a-b)[Math.ceil(times.length * .95) - 1].toFixed(2);

async function* images(child) {
  let offset = 0, frame = Buffer.allocUnsafe(bytes), number = 0;
  for await (const chunk of child.stdout) {
    let pos = 0;
    while (pos < chunk.length) {
      const size = Math.min(bytes - offset, chunk.length - pos);
      chunk.copy(frame, offset, pos, pos + size);
      offset += size;
      pos += size;
      if (offset === bytes) {
        let id = 0;
        for (let bit = 0; bit < 10; bit++) if (frame[16 * width + bit * 32 + 16] > 128) id |= 1 << bit;
        assert.equal(id, reference[number++].id);
        yield { frame, id };
        offset = 0;
        frame = Buffer.allocUnsafe(bytes);
      }
    }
  }
  assert.equal(offset, 0);
  assert.equal(number, reference.length);
}

async function run(source, independent, record) {
  const scheduler = independent && process.argv.includes('--early') ? new CompressedClock(fps) : undefined;
  const lead = scheduler?.lead ?? 0;
  let heartbeat = 0;
  const arrivals = new Map(source.rows.source.map(row => [row.id, row.at]));
  const base = Math.min(...source.rows.source.map(row => row.at - (row.pts - start) * 1000));
  const blocked = time => source.rows.tasks.find(([at, ms]) => at <= base + time && base + time < at + ms);
  const page = fixture('granted', { fps, width, height });
  const { session, connected } = startPage(page, undefined, 'detailed');
  const { host, closed, rpc, socket } = await nativeFixture();
  let up, down, child, childClosed, clock, tick = 0, accepted = 0, received = 0, pictures = 0;
  const groups = [], deliveries = [];
  let ready = false, error, timer, peak = 0, mime, init;
  const media = record && createWriteStream(record, { flags: 'wx' });
  media?.on('error', failure => { error = failure; });
  const elapsed = () => performance.now() - clock;
  async function until(test) {
    const deadline = performance.now() + 15000;
    while (!test()) {
      if (error) throw error;
      assert.ok(performance.now() < deadline, 'Host timed out');
      await wait(2);
    }
  }
  try {
    const config = await rpc('start', { width, height, gpuBoost: false });
    assert.ok(!config.error && !config.busy);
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
        groups.push({ pts, reset: !!(flags & 1), sent: elapsed() });
        peak = Math.max(peak, groups.length - received + deliveries.length);
      }
      up.send(data);
    };
    upload.open();
    const output = page.sockets[1];
    // The native scheduler can acknowledge independently. Reply credit waits for the page.
    function deliver() {
      timer = undefined;
      const task = blocked(elapsed());
      if (task) {
        timer = setTimeout(deliver, Math.max(1, task[0] + task[1] - base - elapsed()));
        return;
      }
      for (const { group, data } of deliveries.splice(0)) {
        group.page = elapsed();
        output.receive(data);
      }
    }
    up.onmessage = ({ data }) => {
      const ack = JSON.parse(data), group = groups[accepted++];
      assert.equal(ack.accepted, group.pts);
      group.ack = elapsed();
      upload.receive(ack);
    };
    down.onmessage = ({ data }) => {
      if (typeof data === 'string') {
        const message = JSON.parse(data);
        if (message.error || message.errorCode) error = Error(message.error || message.errorCode);
        if (message.generation === 1) {
          ready = true;
          ({ mime, init } = message);
        }
        output.receive(message);
        return;
      }
      const view = new DataView(data), group = groups[received];
      const count = view.getUint32(32, true), duration = view.getUint32(52, true);
      assert.equal(count, group.reset ? 1 : 2);
      assert.equal(view.getUint32(48, true), tick);
      assert.equal(duration, group.reset ? 1500 : Math.round((group.pts - groups[received-1].pts) * 45000));
      group.reply = elapsed();
      group.size = data.byteLength - 56;
      group.duration = duration;
      media?.write(Buffer.from(data, 56));
      group.tick = tick;
      group.count = count;
      tick += duration * count;
      pictures += count;
      received++;
      deliveries.push({ group, data });
      if (!timer) deliver();
    };
    output.open();
    await connected;
    await until(() => ready);
    const begin = performance.now();
    child = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', '-protocol_whitelist', 'file,pipe',
      '-hwaccel', 'd3d11va', '-hwaccel_output_format', 'd3d11', '-i', join(dir, fps + '.mp4'),
      '-vf', 'trim=start=' + start + ':end=' + (start + seconds) + ',hwdownload,format=nv12',
      '-fps_mode', 'passthrough', '-c:v', 'rawvideo', '-threads:v', '1', '-f', 'rawvideo', 'pipe:1'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    childClosed = once(child, 'close');
    const inputs = [];
    for await (const { frame, id } of images(child)) {
      clock ??= performance.now() + lead;
      if (!independent && !arrivals.has(id)) continue;
      const due = independent ? 1000 * (id / fps - start) - lead : arrivals.get(id) - base;
      while (elapsed() < due) await wait(Math.max(1, due - elapsed() - 1));
      // A delayed replay timer may itself land in the next captured task.
      while (!independent && blocked(elapsed())) await wait(1);
      const at = elapsed();
      if (scheduler) {
        // Replay inter-heartbeat gaps. A perfect media anchor is only valid for
        // this local uninterrupted 1x clip. Refuse stale or superseded work.
        while (heartbeat < source.rows.source.length && source.rows.source[heartbeat].at - base <= at) {
          const wall = source.rows.source[heartbeat++].at - base;
          assert.ok(scheduler.update(0, wall, start * 1000 + wall, 7000));
        }
        assert.ok(scheduler.take(0, at, id * 1000 / fps), 'lost clock or missing fragment');
      }
      inputs.push({ id, due, at, during: !!blocked(at) });
      page.frame(id, page.video, at + 1000 * start);
      page.render();
      const target = page.copyTargets.pop();
      assert.ok(target, 'Unexpected skipped input at ' + id);
      target.set(frame);
      page.copyOptions.pop();
      page.copies.pop()();
      await flush();
    }
    assert.equal((await childClosed)[0], 0);
    await until(() => received === groups.length && accepted === received && !deliveries.length);
    await flush();
    if (error) throw error;
    if (media) {
      media.end();
      await once(media, 'finish');
    }
    const { counters, recent } = page.report();
    assert.equal(inputs.length, independent ? reference.length : source.uniqueVideo);
    assert.equal(counters.sent, accepted);
    assert.equal(counters.accepted, accepted);
    assert.equal(counters.appended, pictures);
    assert.equal(counters.queueDrops, inputs.length - accepted);
    assert.equal(page.openFrames + recent.pendingAdmissions + recent.pendingReplies + recent.pendingFragments, 0);
    assert.ok(peak <= 8);
    const summary = { fps, independent, lead, inputs: inputs.length, during: inputs.filter(row => row.during).length,
      startMs: +(clock - lead - begin).toFixed(2), lateP95: p95(inputs.map(r => r.at - r.due)), accepted, pictures,
      drops: counters.queueDrops, peak, rttP95: p95(groups.map(g => g.reply - g.sent)),
      pageP95: p95(groups.map(g => g.page - g.sent)),
      after43ms: groups.filter(g => g.page > (g.pts - start) * 1000 + 43).length };
    console.log(summary);
    return { summary, inputs, groups, mime, init };
  } finally {
    scheduler?.invalidate();
    media?.destroy();
    clearTimeout(timer);
    session.stop();
    up?.close();
    down?.close();
    if (child && child.exitCode === null) child.kill();
    host.stdin.end();
    await Promise.all([closed, childClosed]);
  }
}
const traces = trace.runs.filter(row => row.mode === 'visible' && row.busy);
assert.equal(traces.length, 2);
const results = [];
for (const [i, independent] of [[0,false],[0,true],[1,true],[1,false]]) {
  const file = process.argv.includes('--record') ? join(dir, fps + '-' + results.length + '.m4s') : undefined;
  results.push(await run(traces[i], independent, file));
  await writeFile(join(dir, fps + '-host.json'), JSON.stringify(results));
}
