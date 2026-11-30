import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const [dir] = process.argv.slice(2);
assert.ok(dir, 'Usage: node tools/analyze-uplink-chrome.mjs <report-dir with alignment.json>');
const read = async filename => JSON.parse((await readFile(join(dir, filename), 'utf8')).replace(/^\ufeff/, ''));
const [run, alignment, { traceEvents }] = await Promise.all([read('run.json'), read('alignment.json'), read('chrome-uplink-trace.json')]);
const anchor = traceEvents.find(row => row.name === 'webvfg-uplink-clock');
assert.ok(anchor && anchor.ts / 1000 >= run.fromQpc - 1000 && anchor.ts / 1000 <= run.untilQpc,
  'Chrome trace and PresentMon are not on the same QPC clock');
const onThread = (row, thread) => row.pid === thread.pid && row.tid === thread.tid;
const ordered = rows => rows.sort((first, second) => first.ts - second.ts);
const names = (name, thread) => ordered(traceEvents.filter(row => row.name === name && (!thread || onThread(row, thread))));
const socketSends = names('WebSocketSend', anchor).filter(row => row.args.data.dataLength >= 2560 * 1440 * 1.5);
assert.equal(new Set(socketSends.map(row => row.args.data.identifier)).size, 1, 'Expected one renderer frame socket');
const netHeaders = names('WEBSOCKET_SENT_FRAME_HEADER');
assert.equal(new Set(netHeaders.map(row => row.id2.local)).size, 1, 'Expected one network-service frame socket');
const netThread = netHeaders[0];
const netFrames = [];
let fragments;
for (const row of netHeaders) {
  const { opcode, final } = row.args.params;
  if (opcode === 2) fragments = [];
  if (!fragments || (opcode !== 0 && opcode !== 2)) continue;
  fragments.push(row);
  if (final) {
    netFrames.push(fragments);
    fragments = undefined;
  }
}

const traceTag = row => row.args?.chrome_mojo_event_info?.watcher_notify_interface_tag ?? '';
const rendererWatchers = names('SimpleWatcher::OnHandleReady', anchor).filter(row => traceTag(row).endsWith('websocket_channel_impl.cc'));
const networkWatchers = names('SimpleWatcher::OnHandleReady', netThread).filter(row => traceTag(row).endsWith('websocket.cc'));
const rendererTasks = names('ThreadControllerImpl::RunTask', anchor);
const networkTasks = names('ThreadControllerImpl::RunTask', netThread);
const taskFlowId = row => row.id2?.local ?? row.id;
const taskPosts = new Map(traceEvents.filter(row => row.ph === 's' && row.cat?.includes('toplevel.flow') && taskFlowId(row) !== undefined)
  .map(row => [`${row.pid}:${taskFlowId(row)}`, row.ts]));
const taskStarts = thread => ordered(traceEvents.filter(row => row.ph === 'f' && row.cat?.includes('toplevel.flow') && onThread(row, thread)))
  .map(row => ({ ts: row.ts, postedAt: taskPosts.get(`${row.pid}:${taskFlowId(row)}`) }));
const rendererStarts = taskStarts(anchor);
const networkStarts = taskStarts(netThread);
const captureCalls = names('FunctionCall', anchor).filter(row => row.args?.data?.functionName === 'capture');
const readbackWaits = names('GpuChannel::WaitForGetOffsetInRange', anchor);
assert.ok(rendererWatchers.length && networkWatchers.length && captureCalls.length && readbackWaits.length, 'Missing renderer/Mojo markers');

const overlaps = (row, start, end) => Math.max(0, Math.min(row.ts + (row.dur ?? 0), end) - Math.max(row.ts, start));
const range = (rows, start, end) => rows.filter(row => row.ts >= start && row.ts <= end);
const millis = value => Number((value / 1000).toFixed(3));
function watcherQueue(watcher, tasks, starts) {
  if (!watcher || !starts.length) return null;
  const task = tasks.findLast(row => row.ts <= watcher.ts && row.ts + row.dur >= watcher.ts);
  const flow = task && starts.findLast(row => row.ts >= task.ts - 10 && row.ts <= watcher.ts + 10 &&
    Number.isFinite(row.postedAt) && row.postedAt <= task.ts);
  return flow ? millis(task.ts - flow.postedAt) : null;
}
const captureRows = new Map(run.finish.report.profile.capture.map(row => [Math.round(row.pts * 1000), row]));
const frameEvents = alignment.rows.map(row => {
  const capture = captureRows.get(Math.round(row.pts * 1000));
  assert.ok(capture, `Missing capture trace at ${row.pts}`);
  const jsFromAnchor = anchor.ts + 1000 * (capture.at - (run.chromeUplinkAnchor ?? run.anchor) + row.captureToHostMs - row.socketToHostMs);
  const [rendererSend, extra] = range(socketSends, jsFromAnchor - 1250, jsFromAnchor + 1250);
  assert.ok(rendererSend && !extra, `Cannot align renderer send at ${row.pts}`);
  const firstHeader = row.fragmentHeaders[0][1];
  const [network, ...alternatives] = netFrames.filter(frame => frame.length === row.fragmentHeaders.length &&
    Math.abs(frame[0].ts / 1000 - firstHeader) <= 1.1 && frame.every((fragment, index) =>
      fragment.args.params.payload_length === row.fragmentHeaders[index][0] - (row.fragmentHeaders[index - 1]?.[0] ?? 0) &&
      Math.abs(fragment.ts / 1000 - row.fragmentHeaders[index][1]) <= 1.1));
  assert.ok(network && !alternatives.length, `Cannot align network fragments at ${row.pts}`);
  const longGaps = row.gaps.filter(gap => gap.duration >= 5).map(gap => {
    const resume = network[gap.nextFragment].ts;
    const start = gap.hostStart * 1000;
    const lastRenderer = range(rendererWatchers, start - 1000, resume + 50).at(-1);
    const reader = networkWatchers.findLast(watcher => watcher.ts <= resume && watcher.ts + watcher.dur >= resume);
    const overlappingCalls = captureCalls.filter(call => overlaps(call, start, resume));
    const gpuOverlap = readbackWaits.reduce((sum, wait) => sum + (overlappingCalls.some(call =>
      wait.ts >= call.ts && wait.ts < call.ts + call.dur) ? overlaps(wait, start, resume) : 0), 0);
    const renderBusy = rendererTasks.reduce((sum, task) => sum + overlaps(task, start, resume), 0);
    const nearRendererResume = lastRenderer && resume - lastRenderer.ts <= 500;
    return { durationMs: gap.duration, beforeBytes: gap.before, resumeOffsetMs: millis(resume - rendererSend.ts),
      gpuReadbackOverlapMs: millis(gpuOverlap), rendererBusyMs: millis(renderBusy),
      rendererWatcherToHeaderMs: lastRenderer ? millis(resume - lastRenderer.ts) : null,
      networkWatcherToHeaderMs: reader ? millis(resume - reader.ts) : null,
      rendererWatcherQueueMs: watcherQueue(nearRendererResume && lastRenderer, rendererTasks, rendererStarts),
      networkWatcherQueueMs: watcherQueue(reader, networkTasks, networkStarts),
      captureReadbackBlocking: gpuOverlap >= 0.5 * gap.duration * 1000 && !!nearRendererResume && !!reader };
  });
  return { pts: row.pts, rendererToFirstHeaderMs: millis(network[0].ts - rendererSend.ts),
    rendererToLastHeaderMs: millis(network.at(-1).ts - rendererSend.ts), gaps: longGaps };
});

const gaps = frameEvents.flatMap(row => row.gaps);
const tail = values => {
  const sorted = values.filter(Number.isFinite).sort((first, second) => first - second);
  return sorted.length ? sorted[Math.ceil(.95 * sorted.length) - 1] : null;
};
const classified = gaps.filter(row => row.captureReadbackBlocking);
console.log(JSON.stringify({ samples: frameEvents.length, renderer: { pid: anchor.pid, tid: anchor.tid },
  network: { pid: netThread.pid, tid: netThread.tid }, gaps: { minimumMs: 5, total: gaps.length,
    readbackBlocksResume: classified.length, networkWatcherContainsHeader: gaps.filter(row => row.networkWatcherToHeaderMs !== null).length,
    rendererWatcherToHeaderP95Ms: tail(classified.map(row => row.rendererWatcherToHeaderMs)),
    rendererWatcherQueueSamples: gaps.filter(row => row.rendererWatcherQueueMs !== null).length,
    rendererWatcherQueueP95Ms: tail(gaps.map(row => row.rendererWatcherQueueMs)),
    networkWatcherQueueSamples: gaps.filter(row => row.networkWatcherQueueMs !== null).length,
    networkWatcherQueueP95Ms: tail(gaps.map(row => row.networkWatcherQueueMs)),
    networkWatcherToHeaderP95Ms: tail(gaps.map(row => row.networkWatcherToHeaderMs)),
    matchedGpuOverlapP95Ms: tail(classified.map(row => row.gpuReadbackOverlapMs)) }, rows: frameEvents }, null, 2));
