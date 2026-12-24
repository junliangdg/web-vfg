// Replay output callback entry times and ordinals against both panel implementations.
// Synthetic 60 Hz source and matched 90 kHz ticks isolate the panel from transport and decode.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { displayFrames } from './display-frames.mjs';
import { fixture, flush, script, startPage } from './frame-player-fixture.mjs';

const [baseline, ...dirs] = process.argv.slice(2);
assert.ok(dirs.length, 'Pass the old frame-player.js and one or more display recording directories');
const before = await readFile(baseline, 'utf8');
const seconds = 3;

async function replay(events, player, mode) {
  const page = fixture('granted', { player, width: 1280, height: 720, fps: 60, locale: 'zh-CN' });
  const { connected, session } = startPage(page, undefined, 'off');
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
  page.render();
  let packet, index = 10, nextTick = 0;
  up.send = data => { if (typeof data !== 'string') packet = new DataView(data, 0, 12); };
  const start = events[0][1];
  async function present([, at, , , , ordinal]) {
    const tick = (ordinal - events[0][5]) * 750;
    while (nextTick <= tick) {
      page.frame(index++, page.video, at);
      page.copyTargets.pop();
      page.copies.pop()();
      await flush();
      const count = packet.getUint32(0, true) & 1 ? 1 : 2;
      up.receive({ accepted: packet.getFloat64(4, true) });
      packet = undefined;
      const fragment = new ArrayBuffer(generated ? (count > 1 ? 62 : 56) : 57), header = new DataView(fragment);
      if (generated && count > 1) new Uint8Array(fragment, 56).set([0,0,0,1,64,1]);
      header.setUint32(32, count - Number(generated), true);
      header.setUint32(48, nextTick, true);
      header.setUint32(52, 750, true);
      nextTick += count * 750;
      down.receive(fragment);
      await flush();
    }
    page.presentOutput(tick, at, ordinal);
  }
  await present(events[0]);
  session.setStatsMode(mode);
  page.render(start);
  const windows = [];
  let cursor = 1;
  for (let i = 1; i <= seconds; i++) {
    const end = start + i * 1000;
    const first = cursor;
    while (cursor < events.length && events[cursor][1] <= end) await present(events[cursor++]);
    page.render(end);
    const callbacks = cursor - first;
    const submitted = events[cursor - 1][5] - events[first - 1][5];
    const misses = submitted - callbacks;
    if (mode === 'compact') {
      assert.equal(page.panel.textContent, '60 → ' + (player === before ? callbacks : submitted) + ' FPS');
    } else {
      const lines = page.panel.innerText.split('\n');
      assert.equal(lines[0], '原视频 1280×720 · 60.0 FPS');
      assert.equal(lines[1], '→ 增强 ' + submitted + '.0 FPS（合成提交）');
      for (const label of ['合成提交 ' + submitted + '.0', '有效回调 ' + callbacks + '.0',
        '回调漏采 ' + misses, 'Chrome 丢帧 0']) {
        assert.ok(lines.includes(label), page.panel.innerText);
      }
    }
    windows.push({ callbacks, submitted, misses });
  }
  const { counters, profile } = page.report();
  assert.equal(counters.drawn, cursor);
  assert.equal(counters.compositorSubmitted, events[cursor - 1][5] - events[0][5] + 1);
  assert.equal(counters.outputCallbackMisses, counters.compositorSubmitted - cursor);
  assert.equal(counters.queueDrops + page.openFrames, 0);
  if (mode === 'compact') assert.equal(profile, undefined);
  // Only the legacy wire format includes local anchors in received.
  const { received, ...comparable } = counters;
  session.stop();
  assert.equal(counters.received, generated ? counters.appendedSynthetic : counters.appended);
  return { counters: comparable, windows };
}

for (const dir of dirs) {
  const files = (await readdir(dir)).filter(s => /^display-\d+\.json$/.test(s)).sort();
  assert.ok(files.length, 'No recordings in ' + dir);
  for (const file of files) {
    const id = file.slice(8, -5);
    const read = name => readFile(join(dir, name), 'utf8');
    const { runs: [run] } = JSON.parse(await read('strict-' + id + '.json'));
    assert.equal(run.delta.outputUnmatched + run.delta.outputFiltered + run.delta.resets, 0);
    const events = run.events.filter(e => e[0] === 'presented');
    const at = events[0][1];
    assert.ok(at >= run.start.at && at + seconds * 1000 <= run.end.at);
    assert.ok(events.every((e, i) => Number.isSafeInteger(e[5]) && e[5] > 0 &&
      (!i || (e[1] >= events[i - 1][1] && e[5] > events[i - 1][5]))));
    const old = await replay(events, before, 'compact');
    const current = await replay(events, script, 'compact');
    assert.deepEqual(current, old);
    assert.deepEqual(await replay(events, script, 'detailed'), current);
    const { summary } = displayFrames({ ...run, start: { at }, end: { at: at + seconds * 1000 } },
      JSON.parse(await read(file)), await read('present-' + id + '.csv'));
    console.log(JSON.stringify({ dir, id, busy: run.busy, windows: current.windows,
      matchedDisplays: summary.matchedDisplays, displayEvents: summary.displayEvents }));
  }
}
