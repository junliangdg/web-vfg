import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { displayFrames } from './display-frames.mjs';

const from = 1000000;
const gpuPid = 42;
const event = (name, ts, args) => ({ name, pid: 1, tid: 2, ts, args });
const mark = event('webvfg-display-clock', from, {});
const run = { start: { at: 0 }, end: { at: 1000 }, anchorTime: 100, delta: { resets: 0 },
  events: [['presented', 10, 0, 10, .01], ['presented', 20, 0, 20, .02]] };
const commit = ts => ({ name: 'DCompPresenter::Present', ph: 'X', ts, dur: 200, pid: gpuPid });
const events = [mark, commit(from)];
for (let i = 1; i <= 3; i++) {
  const stamp = i * 10000;
  const frame = 'natural_size:1280x720 timestamp:' + stamp + ' range:FULL';
  events.push({ ...event('VideoFrameSubmitter::SubmitFrame', from + stamp, { frame }), dur: 50 },
    event('VideoResourceUpdater::ObtainFrameResource', from + stamp + 5, { Timestamp: stamp }),
    commit(from + stamp + 100),
    event('MojoVideoDecoder::OnVideoFrameDecoded', from + stamp - 1000, { frame }),
    event('VideoFrameCompositor::SetCurrentFrame', from + stamp - 100, { frame }));
}
const csv = ['QPCTime,Runtime,msUntilDisplayed,Dropped,SwapChainAddress,ProcessID,PresentMode',
  '1.0102,DXGI,3,0,0x1,42,Composed: Flip', '1.0202,DXGI,0,1,0x1,42,Composed: Flip',
  '1.0302,DXGI,3,0,0x1,42,Composed: Flip', '1.0102,DXGI,3,0,0x1,99,Composed: Flip'].join('\n');
const check = (data = csv, trace = events) => displayFrames(run, { gpuPid, events: trace }, data).summary;
assert.equal(check().shown, 2);
assert.equal(check().intervalP99, 20);
assert.equal(check().intervalsOver30, 0);
assert.equal(check(csv.replace('1.0302', '1.0552')).intervalsOver30, 1);
assert.equal(check(csv.replace('0x1', '0x2')).intervalP99, undefined);
const fourKEvents = JSON.parse(JSON.stringify(events).replaceAll('1280x720', '3840x2160'));
assert.equal(displayFrames(run, { gpuPid, events: fourKEvents }, csv, '3840x2160').summary.shown, 2);
assert.throws(() => check(csv, fourKEvents), /video track/);
assert.equal(check().shownNoCallback, 1);
assert.equal(check().droppedWithCallback, 1);
assert.equal(check(csv.replace('1.0302', '1.0309')).unknown, 1);
assert.equal(check(csv.replace('1.0102,DXGI,3', '1.0102,DXGI,23')).shown, 0);
assert.equal(check(csv.replace('0x1', '0x2')).unknown, 3);
assert.equal(check(csv.replace('Composed: Flip', 'Other')).matchedDisplayFps, null);
assert.equal(check(csv.replace('1.0102,DXGI,3', '1.0102,DXGI,NA')).unknown, 1);
assert.equal(check(csv, [...events, events[3]]).unknown, 1);
assert.equal(check(csv, [...events, { ...events[3], ts: from + 15000 }]).unknown, 1);
assert.equal(check(csv, events.filter(e => e !== events[3])).unknown, 1);
assert.equal(check(csv, events.filter(e => e !== events[5])).unknown, 1);
assert.equal(check(csv, events.filter(e => e !== events[6])).unknown, 1);
const backing = { ...commit(from + 10100), name: 'DXGISwapChainImageBacking::Present', tid: 7 };
const composed = events.map(e => e === events[4] ? { ...commit(from + 10305), tid: 7 } : e);
assert.equal(check(csv, composed).unknown, 1);
assert.equal(check(csv, [...composed, backing]).shown, 2);
for (const change of [{ tid: 8 }, { pid: 9 }, { dur: 101 }, { dur: 90 }, { dur: 210 }, { dur: undefined }]) {
  assert.equal(check(csv, [...composed, { ...backing, ...change }]).unknown, 1);
}
assert.equal(check(csv, [...composed, backing, backing]).unknown, 1);
assert.equal(check(csv, [...composed, backing, { ...backing, name: 'SwapChainPresenter::VideoProcessorBlt' }]).unknown, 1);
assert.equal(check(csv + '\n1.0104,DXGI,3,0,0x1,42,Composed: Flip', [...composed, backing]).unknown, 1);
assert.equal(check(csv.replace('1.0102,DXGI,3', '1.0102,DXGI,NA'), [...composed, backing]).unknown, 1);
assert.equal(check(csv.replace('1.0102,DXGI,3,0', '1.0102,DXGI,0,1'), [...composed, backing]).dropped, 2);
const noDisplay = check(csv.replaceAll('DXGI,3,0', 'DXGI,0,1'), [...composed, backing]);
assert.equal(noDisplay.droppedCalls, 3);
assert.equal(noDisplay.displayEventFps, null);
assert.equal(noDisplay.matchedDisplayFps, null);
assert.equal(noDisplay.intervalMax, undefined);
assert.throws(() => check(csv, events.slice(1)), /clock/);
assert.throws(() => displayFrames(run, { gpuPid, events, log: 'ETW events were lost' }, csv), /Incomplete/);
console.log('Display mapping, ambiguity and loss checks passed.');

for (const dir of process.argv.slice(2)) {
  const files = (await readdir(dir)).filter(s => /^display-\d+\.json$/.test(s)).sort();
  assert.ok(files.length, 'No complete traces in ' + dir);
  for (const file of files) {
    const id = file.slice(8, -5);
    const read = name => readFile(join(dir, name), 'utf8');
    const trace = JSON.parse(await read(file));
    const { browser, config, runs: [sample] } = JSON.parse(await read('strict-' + id + '.json'));
    assert.equal(files.length, config.order.length, 'Incomplete sequence');
    assert.equal(sample.version, config.order[Number(id)]);
    if (sample.geometry) {
      const { output, viewport } = sample.geometry;
      assert.ok(output.width > 0 && output.height > 0 && output.top >= 0 && output.left >= 0 &&
        output.right <= viewport[0] && output.bottom <= viewport[1], 'Video clipped by viewport');
    }
    const present = await read('present-' + id + '.csv');
    const { summary, evidence } = displayFrames(sample, trace, present);
    const stripped = displayFrames({ ...sample, events: sample.events.filter(e => e[0] !== 'presented') }, trace, present);
    const independent = rows => rows.map(({ callback, ...rest }) => rest);
    assert.deepEqual(independent(stripped.evidence), independent(evidence));
    assert.equal(stripped.summary.shownNoCallback, summary.shown);
    assert.equal(stripped.summary.matchedDisplayFps, summary.matchedDisplayFps);
    const cadence = {};
    for (let i = 0; i < evidence.length - 1; i++) {
      const row = evidence[i], gap = evidence[i + 1].resourceAt - row.resourceAt;
      if (!(gap > 0)) continue;
      const key = Math.round(gap / 5) * 5;
      const bin = cadence[key] ??= { frames: 0, withoutCallback: 0, dropped: 0 };
      bin.frames++;
      if (!row.callback) bin.withoutCallback++;
      if (row.status === 'dropped') bin.dropped++;
    }
    const report = { dir, id, browser, version: sample.version, width: sample.geometry?.width,
      cadence, singleGroups: sample.delta.singleGroups, doubleGroups: sample.delta.doubleGroups,
      busy: sample.busy, rates: sample.rates, waits: sample.delta.waits, queueDrops: sample.delta.queueDrops, ...summary };
    console.log(JSON.stringify(report));
    if (process.env.WEBVFG_WRITE_DISPLAY === '1') await writeFile(join(dir, 'ticks-' + id + '.json'),
      JSON.stringify({ report, evidence }, null, 2), { flag: 'wx' });
  }
}
