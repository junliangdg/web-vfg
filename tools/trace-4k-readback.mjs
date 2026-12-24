// Local limited-range AV1 source and full-range HEVC output, one playback epoch.
// All trace event clocks are in microseconds. Page timestamps and results use ms.
import assert from 'node:assert/strict';

const end = event => event.ts + event.dur;
const sorted = events => events.sort((a, b) => a.ts - b.ts);
const raster = 'RasterDecoderImpl::DoReadbackARGBImagePixelsINTERNAL';

export function readbackMatcher(events, mark, run) {
  const origin = mark.ts / 1000 - run.anchor;
  const gpu = events.filter(e => e.pid === run.gpuPid);
  const planes = sorted(gpu.filter(e => e.name === raster));
  const outputs = sorted(gpu.filter(e => e.name === 'MojoVideoDecoderService::OnDecoderOutput' &&
    e.args.video_frame?.includes('natural_size:3840x2160 ')));
  const appends = new Map();
  for (const a of run.finish.report.profile.appends) {
    appends.set(a.firstTick, a);
    appends.set(a.lastTick, a);
  }
  const buffers = Object.groupBy(events.filter(e => e.pid === mark.pid && e.name === 'VideoDecoderStream::Decode' &&
    e.ph === 'b'), e => /timestamp=(\d+)/.exec(e.args.decoder_buffer)?.[1]);
  function enhancedInput(output) {
    const stamp = /timestamp:(\d+)/.exec(output.args.video_frame)?.[1];
    const append = appends.get(Math.round(Number(stamp) * .09));
    if (!append) return;
    const inputs = (buffers[stamp] ?? []).filter(e => e.ts <= output.ts &&
      e.ts / 1000 - origin >= append.appendStart - 1);
    if (inputs.length !== 1) return;
    const bytes = Number(/size=(\d+)/.exec(inputs[0].args.decoder_buffer)?.[1]);
    if (Number.isFinite(bytes)) return { bytes, start: append.appendStart };
  }
  const reads = sorted(events.filter(e => e.pid === mark.pid && e.name === 'SyncReadbackThread::Readback'));
  const calls = events.filter(e => e.pid === mark.pid && e.name === 'RasterImplementation::ReadbackImagePixels');
  const stamps = Object.groupBy(reads, e => e.args.timestamp);
  const threads = Object.groupBy(reads, e => e.tid);

  function planeInfo(plane) {
    const prior = planes.findLast(p => p.tid === plane.tid && end(p) <= plane.ts);
    const from = Math.max(prior ? end(prior) : -Infinity, plane.ts - 10000);
    // Count output notifications, not physical decoder completions.
    const recent = outputs.filter(o => o.tid === plane.tid && o.ts >= from && o.ts < plane.ts);
    const enhanced = recent.filter(o => o.args.video_frame.includes('range:FULL')).map(enhancedInput);
    const complete = enhanced.length > 0 && enhanced.every(Boolean);
    return { traceStart: plane.ts, wall: plane.dur / 1000, cpu: plane.tdur / 1000, other: (plane.dur - plane.tdur) / 1000,
      enhanced: enhanced.length,
      enhancedBytes: complete ? enhanced.reduce((sum, entry) => sum + entry.bytes, 0) : undefined,
      appendSpan: complete ? enhanced.at(-1).start - enhanced[0].start : undefined,
      source: recent.filter(o => o.args.video_frame.includes('range:LIMITED')).length };
  }

  return c => {
    const stamp = Math.round(c.pts * 1000);
    if (stamps[stamp]?.length !== 1) return;
    const [task] = stamps[stamp];
    const start = task.ts / 1000 - origin, finish = end(task) / 1000 - origin;
    if (start < c.copyStartedAt - .25 || finish > c.copiedAt + .25) return;
    const pair = planes.filter(p => p.ts >= task.ts && end(p) <= end(task));
    if (pair.length !== 2 || pair[0].tid !== pair[1].tid) return;
    const requests = sorted(calls.filter(e => e.tid === task.tid && e.ts >= task.ts && end(e) <= end(task)));
    if (requests.length !== 2 || pair.some((p, i) => p.ts < requests[i].ts || end(p) > end(requests[i]))) return;
    const thread = threads[task.tid];
    const previous = thread[thread.indexOf(task) - 1];
    const submitted = origin + c.copyStartedAt;
    const busy = previous ? Math.max(0, end(previous) / 1000 - Math.max(submitted, previous.ts / 1000)) : 0;
    const source = outputs.filter(o => o.args.video_frame.includes('range:LIMITED') &&
      o.args.video_frame.includes('timestamp:' + stamp + ' '));
    assert.ok(!previous || end(previous) <= task.ts);
    const [first, second] = pair.map(planeInfo);
    return { readQueue: start - c.copyStartedAt, priorBusy: busy, queueResidual: start - c.copyStartedAt - busy,
      sourceOutputAge: source.length === 1 ? (task.ts - source[0].ts) / 1000 : undefined,
      thread: task.dur / 1000, planes: first.wall + second.wall, planeCpu: first.cpu + second.cpu,
      planeOther: first.other + second.other, beforeFirst: (pair[0].ts - task.ts) / 1000,
      between: (pair[1].ts - end(pair[0])) / 1000, afterSecond: (end(task) - end(pair[1])) / 1000,
      first, second, resume: c.copiedAt - finish };
  };
}
