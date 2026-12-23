// Reanalyse local 4K30 measure-uplink reports without starting a browser.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { displayFrames } from './display-frames.mjs';
import { readbackMatcher } from './trace-4k-readback.mjs';

const round = value => +value.toFixed(3);
const bySource = rows => new Map(rows.map(row => [row.sourceId, row]));
function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { n: 0 };
  const at = p => round(sorted[Math.ceil(sorted.length * p) - 1]);
  return { n: sorted.length, p50: at(.5), p95: at(.95), p99: at(.99), max: at(1) };
}
function describe(rows, fields) {
  return Object.fromEntries(fields.map(field => [field, distribution(rows.map(row => row[field]))]));
}
function slowest(rows, key, fields, fraction = .01) {
  const sorted = rows.filter(row => Number.isFinite(row[key])).sort((a, b) => b[key] - a[key]);
  const tail = sorted.slice(0, Math.ceil(sorted.length * fraction));
  if (!tail.length) return;
  const means = {};
  for (const field of fields) {
    if (tail.every(row => Number.isFinite(row[field]))) {
      means[field] = round(tail.reduce((sum, row) => sum + row[field], 0) / tail.length);
    }
  }
  return { means, groups: tail.map(({ dir, pts, tick }) => ({ dir, pts, tick })) };
}

async function traceStages(dir, read, run, profile, from, to) {
  const { traceEvents: events } = JSON.parse(await read('mse-trace.json'));
  const marks = events.filter(e => ['webvfg-display-clock', 'webvfg-mse-clock'].includes(e.name));
  assert.equal(marks.length, 1);
  const [mark] = marks;
  const origin = mark.ts / 1000 - run.anchor;
  const at = event => event.ts / 1000 - origin;
  const renderer = events.filter(e => e.pid === mark.pid);
  const full = renderer.filter(e => e.args?.frame?.includes('range:FULL') && e.args.frame.includes('natural_size:3840x2160 '));
  const decoded = full.filter(e => e.name === 'MojoVideoDecoder::OnVideoFrameDecoded');
  assert.equal(new Set(decoded.map(e => e.tid)).size, 1);
  const frameTick = e => Math.round(Number(/timestamp:(\d+)/.exec(e.args.frame)?.[1]) * .09);
  const decode = Object.groupBy(decoded, frameTick);
  const select = Object.groupBy(full.filter(e => e.name === 'VideoFrameCompositor::SetCurrentFrame'), frameTick);
  const submit = Object.groupBy(full.filter(e => e.name === 'VideoFrameSubmitter::SubmitFrame'), frameTick);
  const starts = Object.groupBy(renderer.filter(e => e.name === 'VideoDecoderStream::Decode' && e.ph === 'b' &&
    e.tid === decoded[0].tid), e => Math.round(Number(/timestamp=(\d+)/.exec(e.args.decoder_buffer)?.[1]) * .09));
  const shown = new Map();
  // v2 CPUStartQPCTime is not a DXGI Present call timestamp.
  if (mark.name === 'webvfg-display-clock') {
    const sample = { anchorTime: run.anchor, start: { at: from }, end: { at: to + 300 },
      delta: { resets: run.finish.report.counters.resets - run.start.report.counters.resets },
      events: profile.mse.map(row => ['presented', 0, 0, 0, row.mediaTime]) };
    const log = await readFile(resolve(dir) + '.log', 'utf8');
    const csv = await read('present.csv');
    const { evidence } = displayFrames(sample, { events, gpuPid: run.gpuPid, log }, csv, '3840x2160');
    for (const row of evidence) if (row.status === 'shown') shown.set(row.tick, row);
  }
  return {
    readback: readbackMatcher(events, mark, run),
    output(tick, c, a) {
      const { displayedAt: screen, resourceAt } = shown.get(tick) ?? {};
      const result = screen === undefined ? {} : { display: screen - c.at, appendToDisplay: screen - a.at };
      if (decode[tick]?.length !== 1 || select[tick]?.length !== 1) return result;
      const ready = at(decode[tick][0]), selected = at(select[tick][0]);
      // AV1 and HEVC may share a decoder thread. Reject ambiguous timestamps.
      const candidates = (starts[tick] ?? []).map(at).filter(t => t >= a.appendStart - 1 && t <= ready);
      if (candidates.length !== 1 || ready > selected) return result;
      const timing = { updateToDecode: candidates[0] - a.at, decode: ready - candidates[0], decodedToSelect: selected - ready };
      if (screen === undefined) return timing;
      // The same frame can be submitted again. Use only the submission carrying the matched resource.
      const calls = (submit[tick] ?? []).filter(e => at(e) <= resourceAt + .001 && at(e) + e.dur / 1000 >= resourceAt - .001);
      if (calls.length !== 1) return result;
      const submitted = at(calls[0]);
      if (selected > submitted || submitted > screen) return result;
      return { ...result, ...timing, selectToSubmit: submitted - selected, submitToDisplay: screen - submitted };
    },
  };
}

async function analyse(dir, receiveOnly) {
  const read = file => readFile(join(dir, file), 'utf8');
  const run = JSON.parse(await read('run.json'));
  const { start, finish } = run;
  const p = finish.report.profile;
  assert.deepEqual(finish.size, [3840, 2160]);
  assert.ok(run.sourceFps === 30 && start.pts < 5.5 && finish.pts >= 14.8 && start.report.epoch === finish.report.epoch &&
    start.report.counters.resets === finish.report.counters.resets && run.readbackSlots === 2, 'Expected continuous 4K30 dual-slot run');
  const lower = receiveOnly ? 8500 : 5500;
  const from = p.source.find(g => g.pts >= lower).at, to = p.source.find(g => g.pts >= 14500).at;
  let trace;
  if (receiveOnly) {
    // The isolation run stops appending at 7.5 s. Allow a second for playback to drain.
    const { traceEvents } = JSON.parse(await read('mse-trace.json'));
    const marks = traceEvents.filter(e => e.name === 'webvfg-display-clock');
    assert.ok(marks.length === 1 && Number.isFinite(run.anchor));
    const origin = marks[0].ts / 1000 - run.anchor;
    assert.ok(!traceEvents.some(e => e.pid === run.gpuPid && e.name === 'MojoVideoDecoderService::OnDecoderOutput' &&
      e.args.video_frame?.includes('range:FULL') && e.ts / 1000 - origin >= from && e.ts / 1000 - origin < to));
    trace = { readback: readbackMatcher(traceEvents, marks[0], run) };
  } else if (run.anchor !== undefined) {
    trace = await traceStages(dir, read, run, p, from, to);
  }
  const replies = bySource(p.transport), appends = bySource(p.appends);
  const mse = new Map(p.mse.map(frame => [frame.tick, frame]));
  const server = new Map(p.serverSends.map((row, i) => [row[0], { row, ingress: p.ingress[i] }]));
  const groups = [], frames = [];
  let pictures = 0;
  for (const c of p.capture.filter(g => g.pts >= lower && g.pts < 14500)) {
    const u = replies.get(c.sourceId), prev = replies.get(c.sourceId - 1), a = appends.get(c.sourceId);
    assert.ok(u && prev && server.has(u.packetId), 'Missing group data in ' + dir + ' at ' + c.pts);
    if (receiveOnly) assert.equal(a, undefined);
    else assert.equal(a?.count, u.count);
    const { row, ingress } = server.get(u.packetId);
    assert.ok(c.sharedReadback && Number.isFinite(c.acceptedAt) && u.inputPayloadBytes === 12441600 &&
      u.pts === c.pts && Math.abs(ingress[0] * 1000 - c.pts) < .01 && row[10].directInput);
    if (groups.length) assert.equal(u.packetId, groups.at(-1).packetId + 1);
    const overlap = Math.max(0, Math.min(prev.hostReceivedAt, c.copiedAt) - Math.max(prev.uploadSocketAt, c.copyStartedAt));
    const down = u.at - u.hostSendAt;
    const group = { dir, pts: c.pts, packetId: u.packetId, overlap, prevNotSent: c.copyStartedAt < prev.uploadSocketAt,
      beforeRead: c.copyStartedAt - c.at, copyCall: c.copyCallMs, read: c.copyMs, ...trace?.readback(c), readyWait: c.sendWaitMs,
      packWait: c.uplinkPackWaitMs ?? 0, pack: c.packMs, send: u.socketSendMs, untilSend: u.uploadSocketAt - c.at,
      up: u.hostReceivedAt - u.uploadSocketAt, workerQueue: ingress[3], upload: row[4], vfg: row[2],
      encode: u.encodeMs.reduce((sum, ms) => sum + ms, 0), mux: row[10].muxMs,
      host: u.hostSendAt - u.hostReceivedAt, sendQueue: row[10].hostSendQueueMs, depth: row[10].outputQueueDepth,
      write: row[1], afterWrite: down - row[1], down, reply: u.at - u.uploadSocketAt, toReply: u.at - c.at,
      ...a && { appendQueue: a.appendStart - a.receivedAt, appendRun: a.at - a.appendStart, append: a.at - a.receivedAt,
        toAppend: a.at - c.at, lead: a.leadMs } };
    assert.ok(Math.abs(group.toReply - group.untilSend - group.up - group.host - group.down) < .01);
    groups.push(group);
    if (receiveOnly) continue;
    pictures += a.count;
    for (const tick of new Set([a.firstTick, a.lastTick])) {
      const x = mse.get(tick);
      if (x) assert.equal(x.sourceId, c.sourceId);
      frames.push({ dir, pts: c.pts, tick, toAppend: group.toAppend, target: x?.targetLeadMs,
        expected: x?.captureToDisplayMs, ...trace?.output(tick, c, a) });
    }
  }
  const waits = receiveOnly ? [] : p.waitEvents.filter(w => w.at >= from && w.at < to).map(w => {
    const next = p.appends.find(a => a.at > w.at && a.lastTick > w.playTick);
    assert.ok(next && replies.has(next.sourceId), 'Missing group after waiting in ' + dir);
    const t = replies.get(next.sourceId);
    const stage = w.at < t.uploadSocketAt ? 'beforeSend' : w.at < t.hostReceivedAt ? 'up' :
      w.at < t.hostSendAt ? 'host' : w.at < t.at ? 'down' : 'append';
    return { stage, remaining: next.at - w.at, lead: w.leadMs };
  });
  assert.ok(groups.length && frames.length === pictures);
  return { dir, traced: !!trace, groups, frames, waits };
}

function summary(runs) {
  const groups = runs.flatMap(r => r.groups), frames = runs.flatMap(r => r.frames), waits = runs.flatMap(r => r.waits);
  const matched = frames.filter(f => Number.isFinite(f.display) && Number.isFinite(f.decode));
  const spans = ['beforeRead', 'read', 'readQueue', 'priorBusy', 'queueResidual', 'sourceOutputAge', 'thread',
    'beforeFirst', 'between', 'afterSecond', 'planes', 'planeCpu', 'planeOther', 'resume', 'readyWait', 'packWait',
    'pack', 'untilSend', 'up', 'host', 'write', 'afterWrite', 'down', 'reply', 'toReply'];
  const shown = ['toAppend', 'updateToDecode', 'decode', 'decodedToSelect', 'selectToSubmit', 'submitToDisplay',
    'appendToDisplay', 'display'];
  const split = Object.groupBy(groups, g => g.prevNotSent ? 'beforePreviousSend' : g.overlap > 1 ? 'uploadInFlight' : 'other');
  const planes = groups.flatMap(g => g.first ? [g.first, g.second] : []);
  const planeFields = ['wall', 'cpu', 'other', 'enhancedBytes', 'appendSpan'];
  return { runs: runs.map(r => r.dir), groups: groups.length, pictures: frames.length,
    raster: { first: describe(groups.flatMap(g => g.first ?? []), planeFields),
      second: describe(groups.flatMap(g => g.second ?? []), planeFields),
      byRecentEnhancedOutputs: Object.fromEntries(Object.entries(Object.groupBy(planes, p => p.enhanced))
        .map(([count, rows]) => [count, describe(rows, planeFields)])) },
    stages: describe(groups, [...spans, 'copyCall', 'send', 'workerQueue', 'upload', 'vfg', 'encode', 'mux', 'sendQueue', 'appendQueue',
      'appendRun', 'append', 'toAppend', 'lead']),
    intervals: [[frames.length ? 5500 : 8500, 10000], [10000, 11000], [11000, 14500]].map(([from, to]) => {
      const within = row => row.pts >= from && row.pts < to;
      const subset = groups.filter(within);
      const pairs = subset.flatMap(g => g.first ? [g.first, g.second] : []).filter(p => p.enhanced === 2);
      return { from, to, afterTwoOutputs: describe(pairs, planeFields),
        ...describe(subset, ['read', 'readQueue', 'priorBusy', 'queueResidual',
        'planes', 'planeCpu', 'planeOther', 'toReply']),
        ...describe(frames.filter(within), ['target', 'appendToDisplay', 'display']) };
    }),
    overlapOver1ms: distribution(groups.filter(g => g.overlap > 1).map(g => g.overlap)),
    packWaitWhenActive: distribution(groups.filter(g => g.packWait > 0).map(g => g.packWait)),
    readStart: Object.fromEntries(Object.entries(split).map(([k, a]) => [k, describe(a, ['read', 'readQueue', 'planes', 'toReply'])])),
    slowestOnePercent: Object.fromEntries(['read', 'reply', 'toReply', 'down'].map(k => [k, slowest(groups, k, spans)])),
    downOver20ms: groups.filter(g => g.down > 20).length,
    downOver20msDepthOne: groups.filter(g => g.down > 20 && g.depth === 1).length,
    waiting: { ...describe(waits, ['lead', 'remaining']), belowOneGroup: waits.filter(w => w.lead < 1000 / 30).length,
      stages: Object.fromEntries(Object.entries(
      Object.groupBy(waits, w => w.stage)).map(([k, v]) => [k, v.length])) },
    output: describe(frames, ['target', 'expected', 'decode', 'decodedToSelect', 'display', 'appendToDisplay']),
    matchedStages: describe(matched, shown), slowestDisplayFivePercent: slowest(matched, 'display', shown, .05) };
}

const dirs = process.argv.slice(2);
const receiveOnly = dirs[0] === '--receive-only';
if (receiveOnly) dirs.shift();
assert.ok(dirs.length, 'Usage: node tools/analyze-4k-pipeline.mjs [--receive-only] REPORT_DIR ...');
const runs = [];
for (const dir of dirs) runs.push(await analyse(dir, receiveOnly));
const batches = Object.groupBy(runs, r => receiveOnly ? 'receiveOnly' : r.traced ? 'traced' : 'plain');
console.log(JSON.stringify(Object.fromEntries(Object.entries(batches).map(([k, batch]) => [k, summary(batch)])), null, 2));
