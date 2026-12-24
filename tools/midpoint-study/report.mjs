import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { readbackMatcher } from '../trace-4k-readback.mjs';
import { displayFrames } from '../../build/midpoint/display.mjs';

const round = v => +v.toFixed(2);
function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const pct = p => round(sorted[Math.ceil(sorted.length * p) - 1]);
  return sorted.length ? [pct(.5), pct(.95), pct(.99), pct(1)] : [];
}

function report(name) {
  const dir = 'build/midpoint/' + name + '/';
  const read = path => readFileSync(dir + path, 'utf8');
  const run = JSON.parse(read('run.json'));
  const b = run.side !== 'A';
  const events = JSON.parse(read('mse-trace.json')).traceEvents;
  const mark = events.find(e => e.name === 'webvfg-display-clock');
  const f = run.finish.report, p = f.profile;
  // A missing rVFC at exactly 5.5 or 14.5 s must not shift the media cohort.
  function boundary(pts) {
    const after = p.source.find(c => c.pts >= pts);
    if (after?.pts === pts) return after;
    const before = p.source.findLast(c => c.pts < pts);
    assert.ok(before && after && after.pts - before.pts < 100 && before.epoch === after.epoch);
    return { pts, at: before.at + (after.at - before.at) * (pts - before.pts) / (after.pts - before.pts), interpolated: true };
  }
  const start = boundary(5500), end = boundary(14500);
  assert.ok(start && end && run.start.now < start.at && run.finish.now > end.at);
  assert.equal(run.readbackSlots, 2);
  assert.equal(run.testUpload, 'registered');
  assert.equal(run.expectedTransport, 'direct');
  assert.ok(read('restored.txt'));
  const window = c => c.pts >= 5500 && c.pts < 14500;
  const inside = e => e.ts >= mark.ts + (start.at - run.anchor) * 1000 && e.ts < mark.ts + (end.at - run.anchor) * 1000;
  const gpu = events.filter(e => e.pid === run.gpuPid && e.ph === 'X');
  const d3d = gpu.filter(e => e.name === 'D3DVideoDecoder::OutputResult');
  const enhanced = events.filter(e => inside(e) && e.pid === run.gpuPid &&
    e.name === 'MojoVideoDecoderService::OnDecoderOutput' && e.args.video_frame?.includes('range:FULL'));
  assert.ok(enhanced.length && enhanced.every(e => d3d.some(d => d.tid === e.tid && d.ts <= e.ts && e.ts <= d.ts + d.dur)));
  const capture = p.capture.filter(window);
  const transport = p.transport.filter(window);
  const sends = new Map(p.serverSends.map(row => [row[0], row.at(-1)]));
  const direct = transport.filter(c => sends.get(c.packetId)?.directInput).length;
  const ids = capture.map(c => c.sourceId);
  assert.deepEqual(transport.map(c => c.sourceId), ids);
  assert.ok(capture.every(c => c.sharedReadback && c.format === 'NV12' && c.acceptedAt));
  assert.ok(transport.every((c, i) => !i || c.packetId === transport[i - 1].packetId + 1));
  const size = run.start.size.join('x');
  const tasks = size === '3840x2160' ? capture.map(readbackMatcher(events, mark, run)) : [];
  const peak = tasks.filter((task, i) => task && capture[i].pts >= 10000 && capture[i].pts < 11000);
  const stamp = row => b ? Math.round(row.pts * 90) : row.tick;
  const callbacks = p.mse.map(row => ['presented', 0, 0, 0, stamp(row) / 90000]);
  const { summary, evidence } = displayFrames({ generator: b, anchorTime: run.anchor, start, end,
    delta: { resets: f.counters.resets - run.start.report.counters.resets }, events: callbacks },
    { events, gpuPid: run.gpuPid }, read('present.csv'), size);

  // Join independently of rVFC. For a pair, latency starts at capture of the later input.
  const lookup = new Map();
  if (b) {
    for (const w of p.writes) lookup.set(stamp(w), w);
  } else {
    const inputs = new Map(p.transport.map(c => [c.sourceId, c]));
    for (const a of p.appends) {
      const row = inputs.get(a.sourceId);
      if (!row) continue;
      lookup.set(a.firstTick, { ...row, synthetic: a.count === 2 });
      lookup.set(a.lastTick, { ...row, synthetic: false });
    }
  }
  const shown = evidence.filter(e => e.status === 'shown').map(e => {
    const row = lookup.get(e.tick);
    assert.ok(row && row.capturedAt < e.displayedAt);
    return { ...e, synthetic: row.synthetic, latency: e.displayedAt - row.capturedAt };
  });
  const writes = p.writes?.filter(window);
  const arrivals = new Map(transport.map(c => [c.sourceId, c.at]));
  const missed = (f.media.misses ?? p.timeouts)?.filter(c => window({pts: c.anchor})).map(m => ({ ...m,
    ready: m.ready ?? p.decodes?.find(d => d.anchor === m.anchor)?.ready }));
  // Intersect the submission-to-output interval with the actual D3D output
  // thread. A nested CPU/GPU readback is not time spent decoding HEVC.
  const origin = mark.ts / 1000 - run.anchor;
  const planes = gpu.filter(e => e.name === 'RasterDecoderImpl::DoReadbackARGBImagePixelsINTERNAL');
  // Match the full cohort, not just timeouts. Account for a read that was
  // already in progress separately from planes starting after submission.
  const outputs = Object.groupBy(gpu.filter(e => e.name === 'MojoVideoDecoderService::OnDecoderOutput' &&
    e.args.video_frame?.includes('range:FULL')), e => /timestamp:([0-9]+)/.exec(e.args.video_frame)?.[1]);
  const samples = p.decodes?.filter(d => window({ pts: d.anchor })) ?? [];
  const issuedAt = new Map();
  tasks.forEach((task,i) => {
    if (!task) return;
    for (const plane of [task.first, task.second]) issuedAt.set(plane.traceStart, capture[i].copyStartedAt);
  });
  const contention = [];
  for (const sample of samples) {
    const match = outputs[sample.ts];
    if (match?.length !== 1) continue;
    const [out] = match;
    const from = (sample.submitted + origin) * 1000;
    if (out.ts < from || out.ts / 1000 - origin > sample.ready + .25 ||
        !d3d.some(d => d.tid === out.tid && d.ts <= out.ts && out.ts <= d.ts + d.dur)) continue;
    const overlaps = planes.filter(x => x.tid === out.tid && x.ts < out.ts && x.ts + x.dur > from);
    const total = list => list.reduce((sum, x) => sum + (Math.min(out.ts, x.ts + x.dur) - Math.max(from, x.ts)) / 1000, 0);
    const running = total(overlaps.filter(x => x.ts <= from));
    // A UV plane starting after submission can belong to a much earlier copyTo.
    const later = total(overlaps.filter(x => issuedAt.get(x.ts) > sample.submitted));
    const unassigned = total(overlaps.filter(x => !issuedAt.has(x.ts)));
    const issued = p.capture.filter(c => c.copyStartedAt >= sample.submitted && c.copyStartedAt < out.ts / 1000 - origin);
    contention.push({ ...sample, running, later, unassigned, overlap: total(overlaps), newCopies: issued.length,
      toOutput: (out.ts - from) / 1000, toJs: sample.ready - (out.ts / 1000 - origin) });
  }
  const sum = key => round(contention.reduce((n, x) => n + x[key], 0));
  let stages;
  if (tasks.length && samples.length && writes) {
    const rows = transport.map((t, i) => {
      const c = capture[i], task = tasks[i];
      const decoded = contention.find(d => d.anchor === t.pts);
      const w = writes.find(w => w.sourceId === c.sourceId && w.synthetic);
      return { pts: c.pts, wait: c.copyStartedAt - c.at, queue: task?.readQueue,
        y: task?.first.wall, uv: task?.second.wall, resume: task?.resume, copy: c.copyMs,
        afterCopy: c.sentAt - c.copiedAt, beforePack: (c.packStartedAt ?? c.sentAt - c.packMs - c.portSendMs) - c.copiedAt,
        packWait: c.uplinkPackWaitMs ?? 0, pack: c.packMs, send: c.portSendMs,
        toHost: t.hostReceivedAt - c.sentAt, native: t.nativeMs, vfg: t.vfgMs,
        encode: t.encodeMs[0], down: t.backendToPageMs, rtt: t.rttMs,
        toOutput: decoded?.toOutput, js: decoded?.toJs, overlap: decoded?.overlap,
        toReady: decoded?.ready - c.at, hold: w?.at - decoded?.ready };
    });
    const gaps = writes.slice(1).map((w,i) => ({ pts: w.pts, gap: w.pts - writes[i].pts,
      elapsed: w.at - writes[i].at, single: !w.synthetic && w.sourceId !== writes[i].sourceId,
      margin: w.due - w.readyAt }));
    const tail = rows.filter(x => Number.isFinite(x.toReady)).sort((a,b) => b.toReady - a.toReady)
      .slice(0, Math.ceil(.01 * samples.length));
    const keys = Object.keys(rows[0]).slice(1);
    const phases = Object.fromEntries(keys.map(k => [k, stats(rows.map(x => x[k]))]));
    const timing = gaps.filter(g => g.elapsed > 30);
    const holes = gaps.filter(g => g.gap > 25);
    const average = list => Object.fromEntries(keys.filter(k => list.every(row => Number.isFinite(row[k])))
      .map(k => [k,round(list.reduce((n,row) => n + row[k],0) / list.length)]));
    const slowReplies = rows.toSorted((a,b) => b.rtt - a.rtt).slice(0, Math.ceil(.01 * rows.length));
    // Optimistic subtraction only, with all other work held fixed. This is
    // not an estimate of a changed GPU schedule or a prediction of FPS.
    const deferral = { later:sum('later'), unassigned:sum('unassigned'),
      affected:contention.filter(d => d.later > 0).length,
      withoutLater:stats(contention.map(d => d.ready - d.submitted - d.later)) };
    stages = { phases, tailAvg: average(tail), replyTailAvg: average(slowReplies), deferral,
      writeIntervals: stats(gaps.map(g => g.elapsed)), longWrites: timing.length,
      longWithHole: timing.filter(g => g.gap > 25).length, holes: holes.length,
      singleHoles: holes.filter(g => g.single).length, margin: stats(holes.map(g => g.margin)),
      readOver20: rows.filter(r => r.queue > 20).length, decodeOver12: contention.filter(d => d.ready - d.submitted > 12).length,
      busyOver12: contention.filter(d => d.ready - d.submitted > 12 && d.running > 0).length };
    writeFileSync(dir + 'stages.json', JSON.stringify({ stages, tail, slowReplies, rows, gaps }, null, 2));
  }
  if (samples.length) assert.ok(contention.length, 'No decoder timestamps matched');
  const competition = { samples: samples.length, matched: contention.length,
    busy: contention.filter(x => x.running > 0).length, any: contention.filter(x => x.overlap > 0).length,
    newCopies: sum('newCopies'), running: sum('running'), overlap: sum('overlap'), total: sum('toOutput'), js: sum('toJs'),
    busyDecode: stats(contention.filter(x => x.running > 0).map(x => x.ready - x.submitted)),
    freeDecode: stats(contention.filter(x => !x.overlap).map(x => x.ready - x.submitted)),
    allDecode: stats(samples.map(x => x.ready - x.submitted)),
    deferrals: p.blocking?.decodeWait?.frames ?? 0, afterBusy: f.counters.deferredAfterBusy ?? 0 };
  const timeouts = (missed ?? []).map(m => {
    const ts = Math.round(m.pts * 1000);
    const match = enhanced.filter(e => e.args.video_frame.includes('timestamp:' + ts + ' '));
    const row = { ...m, submitLate: round(m.submitted - m.due), wait: round(m.at - m.submitted) };
    if (match.length !== 1 || !m.ready) return row;
    const [out] = match;
    const from = (m.submitted + origin) * 1000;
    if (out.ts < from || out.ts / 1000 - origin > m.ready + .25) return row;
    const occupied = planes.filter(p => p.tid === out.tid && p.ts < out.ts && p.ts + p.dur > from)
      .reduce((sum, p) => sum + Math.min(out.ts, p.ts + p.dur) - Math.max(p.ts, from), 0);
    return { ...row, toD3DOutput: round((out.ts - from) / 1000), readOverlap: round(occupied / 1000),
      toJS: round(m.ready - (out.ts / 1000 - origin)) };
  });
  const cold = f.media.startup?.find(c => c.count === 2);
  // Hold the observed arrivals and decoder outputs fixed. Include late
  // outputs discarded by the writer. This cannot predict new GPU contention.
  let leadStudy;
  if (b && cold && f.counters.resets === run.start.report.counters.resets) {
    const initial = f.media.startup[0];
    const base = initial.input - initial.pts;
    const mids = new Map(p.writes.filter(w => w.synthetic).map(w => [w.sourceId, w]));
    const late = new Map(missed.map(m => [m.anchor, m]));
    const pairs = transport.filter(t => t.count === 2);
    const offsets = pairs.map(t => {
      const w = mids.get(t.sourceId), m = late.get(t.pts);
      return (w?.readyAt ?? m?.ready) - (w?.pts ?? m?.pts) - base;
    }).filter(Number.isFinite);
    // Even with instant writer completion, holding every original to its
    // fixed deadline can leave eight older groups outstanding at send time.
    const earlier = p.capture.filter(c => c.epoch === capture[0]?.epoch && c.pts < end.pts);
    leadStudy = { pairs: pairs.length, matched: offsets.length, readyOffset: stats(offsets),
      sourcePhase: stats(pairs.map(t => t.capturedAt - t.pts - base)),
      fixed: [125, 135, 140, 150].map(ms => ({ ms,
        late: offsets.filter(value => value > ms).length,
        latePlus4: offsets.filter(value => value > ms + 4).length,
        creditConflicts: capture.filter(c => earlier.filter(a => a.pts < c.pts && base + a.pts + ms - 1 > c.sentAt).length >= 8).length
      })) };
  }
  if (b) {
    assert.ok(writes.every((w, i) => w.fullRange === w.synthetic && w.width === run.start.size[0] && w.height === run.start.size[1] &&
      (!i || (w.ts > writes[i - 1].ts && w.tick > writes[i - 1].tick))));
    if (!['P', 'U', 'S', 'N', 'J', 'K', 'M', 'F', 'T', 'V', 'R', 'W'].includes(run.side)) assert.equal(JSON.parse(read('cleanup.json')).retainedFrames, 0);
    assert.equal(f.media.acquired - f.media.released, f.media.held);
  }
  const results = {
    stages,
    competition, sourceCallbacks: p.source.filter(window).length,
    audioLead: stats(f.samples.filter(x => window({pts:x[1]})).map(x => x[6])),
    creditDrops: f.counters.replyCreditDrops - run.start.report.counters.replyCreditDrops,
    priorBusy: stats(tasks.map(c => c?.priorBusy)), planeCpu: stats(tasks.map(c => c?.planeCpu)),
    planeOther: stats(tasks.map(c => c?.planeOther)),
    name, groups: capture.length, direct, matchedTasks: tasks.filter(Boolean).length, enhanced: enhanced.length, leadStudy,
    interpolated: [start, end].filter(c => c.interpolated).map(c => c.pts),
    firstMid: f.media.firstMid, firstReplyLate: cold && round(cold.reply - cold.due),
    firstDecode: cold?.ready && round(cold.ready - cold.reply),
    missedGroups: missed?.length, lateAtSubmit: missed?.filter(c => c.submitted >= c.due + 4).length,
    immediate: missed?.filter(c => c.at - c.submitted < .5).length,
    missedDecode: stats(missed?.map(c => c.ready - c.submitted) ?? []),
    writeBurst: writes?.filter((w, i) => i && w.at - writes[i-1].at < 6).length,
    writtenDecode: stats(writes?.filter(w => w.synthetic).map(w => w.readyAt - arrivals.get(w.sourceId)) ?? []),
    callbackLead: stats(p.mse.filter(window).map(w => w.targetLeadMs)),
    writeLateness: stats(writes?.map(w => w.at - w.due) ?? []),
    copyBusyDrops: f.counters.copyBusyDrops - run.start.report.counters.copyBusyDrops,
    stale: f.media.staleCallbacks, repeats: f.media.repeats, clockDifferences: f.counters.captureClockDifferences,
    pairs: transport.filter(c => c.count === 2).length, unmatched: f.counters.outputUnmatched,
    sinceStartUnmatched: f.counters.outputUnmatched - run.start.report.counters.outputUnmatched,
    missedAtStart: run.start.report.media.missed, peakQueue: stats(peak.map(c => c.readQueue)),
    peakPlanes: stats(peak.map(c => c.planes)), peakCount: peak.length,
    payloadMB: round(transport.reduce((n, c) => n + c.payloadBytes - 24, 0) / 1e6),
    encode: stats(transport.map(c => c.encodeMs.reduce((a, b) => a + b, 0))),
    copy: stats(capture.map(c => c.copyMs)), queue: stats(tasks.map(c => c?.readQueue)),
    planes: stats(tasks.map(c => c?.planes)), ackFromSend: stats(capture.map(c => c.acceptedAt - c.sentAt)),
    downlink: stats(transport.map(c => c.backendToPageMs)), rtt: stats(transport.map(c => c.rttMs)),
    downlinkTail: transport.slice().sort((a, b) => b.backendToPageMs - a.backendToPageMs).slice(0, 5)
      .map(({ pts, backendToPageMs, backendQueueMs, wsToChromeMs, deliveryWaitMs }) =>
        ({ pts, backendToPageMs, backendQueueMs, wsToChromeMs, deliveryWaitMs })),
    callbacks: p.mse.filter(window).length, peak: f.peakFrames, writes: writes?.length,
    originals: writes?.filter(w => !w.synthetic).length, skipped: b ? f.media.missed - run.start.report.media.missed : undefined,
    latency: stats(shown.map(c => c.latency)), shownSynthetic: shown.filter(c => c.synthetic).length,
    anchorLatency: stats(shown.filter(c => !c.synthetic).map(c => c.latency)),
    syntheticLatency: stats(shown.filter(c => c.synthetic).map(c => c.latency)), ...summary
  };
  writeFileSync(dir + 'display.json', JSON.stringify({ results, evidence, shown, timeouts, contention }, null, 2));
  return results;
}
for (const name of process.argv.slice(2)) {
  const row = report(name);
  console.log(JSON.stringify(row));
  if (row.sinceStartUnmatched) {
    console.error(name + ' has unmatched callbacks. Do not promote.');
    process.exitCode = 1;
  }
}
