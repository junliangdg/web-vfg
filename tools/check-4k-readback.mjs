import assert from 'node:assert/strict';
import { readbackMatcher } from './trace-4k-readback.mjs';

const mark = { pid: 1, ts: 100000 };
const run = { anchor: 100, gpuPid: 2, finish: { report: { profile: {
  appends: [{ firstTick: 3000, lastTick: 4500, appendStart: 10 }],
} } } };
const capture = { pts: 100, copyStartedAt: 10, copiedAt: 31 };
const event = (name, ts, dur, args = {}, pid = 1) =>
  ({ name, ts, dur, args, pid, tid: pid, tdur: 1000, ph: 'X' });
const read = 'SyncReadbackThread::Readback';
const call = 'RasterImplementation::ReadbackImagePixels';
const raster = 'RasterDecoderImpl::DoReadbackARGBImagePixelsINTERNAL';
const output = (stamp, ts) => event('MojoVideoDecoderService::OnDecoderOutput', ts, 15,
  { video_frame: 'natural_size:3840x2160 timestamp:' + stamp + ' range:FULL' }, 2);
const buffer = (stamp, size) => ({ ...event('VideoDecoderStream::Decode', 11000, 0,
  { decoder_buffer: 'timestamp=' + stamp + ' size=' + size }), ph: 'b' });
const first = event(raster, 16000, 6000, {}, 2);
const events = [
  event(read, 5000, 9000, { timestamp: 66667 }), event(read, 14100, 15900, { timestamp: 100000 }),
  event(call, 15000, 8000), event(call, 24000, 5500),
  first, event(raster, 25000, 4000, {}, 2),
  output(33333, 12500), output(50000, 13500), buffer(33333, 123), buffer(50000, 456),
];
const match = list => readbackMatcher(list, mark, run)(capture);
const row = match(events.toReversed());
assert.equal(row.priorBusy, 4);
assert.ok(Math.abs(row.queueResidual - .1) < .001);
assert.equal(row.first.enhanced, 2);
assert.equal(row.first.traceStart, 16000);
assert.equal(row.second.traceStart, 25000);
assert.equal(row.first.enhancedBytes, 579);
assert.equal(row.second.enhanced, 0);
assert.equal(row.planeOther, 8);
assert.equal(row.beforeFirst + row.planes + row.between + row.afterSecond, row.thread);
assert.equal(match([...events, buffer(33333, 987)]).first.enhancedBytes, undefined);
assert.equal(match([...events, first]), undefined);
assert.equal(match(events.filter(e => e !== first)), undefined);
assert.equal(match([...events, events[1]]), undefined);
assert.equal(match(events.map(e => e === first ? { ...e, ts: 14500 } : e)), undefined);
console.log('4K readback queue, nested planes, output windows and ambiguous inputs passed.');
