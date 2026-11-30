import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const round = value => +value.toFixed(3);
function p95(values) {
  const sorted = values.filter(Number.isFinite).sort((first, second) => first - second);
  return sorted.length ? round(sorted[Math.ceil(sorted.length * .95) - 1]) : null;
}
const intervals = times => times.slice(1).map((value, index) => value - times[index]);
const seconds = (times, start, length) => Array.from({ length }, (_, index) =>
  times.filter(value => value >= start + index * 1000 && value < start + (index + 1) * 1000).length);
const rate = times => times.length > 1 ? round(1000 * (times.length - 1) / (times.at(-1) - times[0])) : null;
const metric = (rows, select) => p95(rows.map(select));
function tail(values) {
  const sorted = values.filter(Number.isFinite).sort((first, second) => first - second);
  const percentile = fraction => sorted.length ? round(sorted[Math.ceil(sorted.length * fraction) - 1]) : null;
  return { p95: percentile(.95), p99: percentile(.99), max: percentile(1) };
}

function displayChains(csv, run) {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  const names = header.replace(/^\uFEFF/, '').split(',');
  const chains = new Map();
  for (const line of lines) {
    const row = Object.fromEntries(line.split(',').map((value, index) => [names[index], value]));
    const start = +row.CPUStartQPCTime;
    if (+row.ProcessID !== run.gpuPid || row.PresentRuntime !== 'DXGI' || row.SwapChainAddress === '0x0' ||
        start < run.fromQpc || start >= run.untilQpc) continue;
    const key = `${row.SwapChainAddress}/${row.VidPnSourceId}/${row.LayerIndex}`;
    const chain = chains.get(key) ?? { key, submitted: 0, modes: new Set(), presents: [], noDisplay: 0 };
    chain.modes.add(row.PresentMode);
    chain.submitted++;
    if (!row.DisplayedTime || row.DisplayedTime === 'NA' || !row.DisplayLatency || !Number.isFinite(+row.DisplayLatency)) chain.noDisplay++;
    else {
      chain.presents.push({ start, displayed: start + +row.DisplayLatency });
    }
    chains.set(key, chain);
  }
  return [...chains.values()].sort((first, second) => second.presents.length - first.presents.length);
}

function summarizeDisplay({ presents, modes, ...chain }) {
  const times = [...new Set(presents.map(row => round(row.displayed)))].sort((first, second) => first - second);
  const gaps = intervals(times);
  return { ...chain, modes: [...modes], frames: times.length, fps: rate(times), intervalP95: p95(gaps),
    flipP95: metric(presents, row => row.displayed - row.start), maxGapMs: gaps.length ? round(Math.max(...gaps)) : null,
    perSecond: seconds(times, times[0], times.length ? Math.floor((times.at(-1) - times[0]) / 1000) : 0) };
}

function matchMsePresents(traceEvents, mark, run, rows, chain, origin) {
  if (!chain || chain.modes.size !== 1 || !chain.modes.has('Hardware Composed: Independent Flip')) return [];
  const resources = traceEvents.filter(event => event.pid === mark.pid && event.name === 'VideoResourceUpdater::ObtainFrameResource' &&
    Number.isFinite(event.args?.Timestamp)).sort((first, second) => first.ts - second.ts);
  const commits = traceEvents.filter(event => event.pid === run.gpuPid && event.name === 'DCompPresenter::Present' && event.ph === 'X')
    .sort((first, second) => first.ts - second.ts);
  const presents = [...chain.presents].sort((first, second) => first.start - second.start);
  const byTick = new Map(rows.map(row => [row.tick, row]));
  const matched = new Map();
  let nextResource = 0, nextPresent = 0;
  for (const [index, commit] of commits.entries()) {
    if (!index) continue;
    while (resources[nextResource]?.ts <= commits[index - 1].ts) nextResource++;
    const resource = resources[nextResource];
    if (!resource || resource.ts >= commit.ts || resources[nextResource + 1]?.ts < commit.ts) continue;
    while (presents[nextPresent]?.start < commit.ts / 1000) nextPresent++;
    const present = presents[nextPresent], end = (commit.ts + commit.dur) / 1000;
    if (!present || present.start > end || presents[nextPresent + 1]?.start <= end) continue;
    const tick = Math.round(resource.args.Timestamp * .09);
    const row = byTick.get(tick), selectedResource = resource.ts / 1000 - origin;
    if (!row || Math.abs(selectedResource - row.presentationTime) > 15) continue;
    const displayed = present.displayed - origin;
    if (displayed < selectedResource) continue;
    const timing = { tick, displayed, captureToDisplay: displayed - row.capturedAt, resourceToDisplay: displayed - selectedResource,
      expectedToDisplay: displayed - row.expectedDisplayTime };
    if (matched.has(tick)) matched.set(tick, null);
    else matched.set(tick, timing);
  }
  return [...matched.values()].filter(Boolean);
}

async function summarizeMseTrace(dir, run, rows, chain) {
  if (run.anchor === undefined) return undefined;
  const { traceEvents } = JSON.parse(await readFile(join(dir, 'mse-trace.json'), 'utf8'));
  const mark = traceEvents.find(event => event.name === 'webvfg-mse-clock');
  if (!mark) throw Error('Could not align MSE trace to page clock');
  const origin = mark.ts / 1000 - run.anchor;
  if (mark.ts / 1000 < run.fromQpc - 1000 || mark.ts / 1000 > run.untilQpc) throw Error('Chrome trace and PresentMon do not share the QPC clock');
  const start = new Map(), decoded = new Map(), selected = new Map(), submitted = new Map();
  let decoderTrack;
  for (const event of traceEvents) {
    if (event.pid !== mark.pid) continue;
    const frame = event.args?.frame;
    if (event.name === 'MojoVideoDecoder::OnVideoFrameDecoded' && frame?.includes('range:FULL')) decoderTrack = event.tid;
  }
  for (const event of traceEvents) {
    if (event.pid !== mark.pid) continue;
    const frame = event.args?.frame;
    const stamp = event.name === 'VideoDecoderStream::Decode' && event.ph === 'b' && event.tid === decoderTrack ?
      /timestamp=(\d+)/.exec(event.args?.decoder_buffer ?? '')?.[1] :
      frame?.includes('range:FULL') ? /timestamp:(\d+)/.exec(frame)?.[1] : undefined;
    if (stamp === undefined) continue;
    const collection = event.name === 'VideoDecoderStream::Decode' ? start :
      event.name === 'MojoVideoDecoder::OnVideoFrameDecoded' ? decoded :
      event.name === 'VideoFrameCompositor::SetCurrentFrame' ? selected :
      event.name === 'VideoFrameSubmitter::SubmitFrame' ? submitted : undefined;
    if (!collection) continue;
    const tick = Math.round(Number(stamp) * .09);
    const at = event.ts / 1000 - origin;
    if (collection === start) {
      const candidates = start.get(tick) ?? [];
      candidates.push(at);
      start.set(tick, candidates);
    } else if (!collection.has(tick) || collection.get(tick) > at) collection.set(tick, at);
  }
  const samples = rows.flatMap(row => {
    const didDecode = decoded.get(row.tick), selectAt = selected.get(row.tick), submitAt = submitted.get(row.tick);
    const decodeAt = (start.get(row.tick) ?? []).filter(at => at <= didDecode && at >= row.appendStart - 1)
      .sort((first, second) => second - first)[0];
    if (![decodeAt, didDecode, selectAt, submitAt, row.appendStart].every(Number.isFinite) ||
        decodeAt < row.appendStart - 1 || didDecode < decodeAt || selectAt < didDecode || submitAt < selectAt ||
        Math.abs(submitAt - row.presentationTime) > 20) return [];
    return [{ appendToDecode: Math.max(0, decodeAt - row.appendStart), decode: didDecode - decodeAt,
      decodedToSelected: selectAt - didDecode, selectToSubmit: submitAt - selectAt,
      submittedToExpected: row.expectedDisplayTime - submitAt }];
  });
  const measuredPresents = matchMsePresents(traceEvents, mark, run, rows, chain, origin);
  const waits = (run.finish.report.profile.waitEvents ?? []).filter(event => event.at >= run.start.now && event.at < run.finish.now &&
    !event.seeking && !event.paused);
  const appends = run.finish.report.profile.appends ?? [];
  const packets = new Map(run.finish.report.profile.transport.map(row => [row.sourceId, row]));
  const server = new Map(run.finish.report.profile.serverSends.map(row => [row[0], row]));
  const captures = new Map(run.finish.report.profile.capture.map(row => [row.sourceId, row]));
  const byDisplay = new Map(measuredPresents.map(row => [round(row.displayed + origin), row.tick]));
  const displayTimes = [...new Set((chain?.presents ?? []).map(row => round(row.displayed)))].sort((first, second) => first - second);
  const longGaps = intervals(displayTimes).flatMap((value, index) => {
    if (value < 24) return [];
    const from = displayTimes[index], to = displayTimes[index + 1];
    const at = to - origin;
    const beforeTick = byDisplay.get(from), afterTick = byDisplay.get(to);
    return [{ from: round(from - origin), at: round(at), gapMs: round(value), beforeTick, afterTick }];
  });
  const frameWaits = waits.map(event => {
    const previous = appends.findLast(row => row.at <= event.at);
    const next = appends.find(row => row.at > event.at && row.lastTick > event.playTick);
    const packet = packets.get(next?.sourceId);
    const native = server.get(packet?.packetId);
    const beforeCapture = captures.get(previous?.sourceId), afterCapture = captures.get(next?.sourceId);
    const overlapping = longGaps.filter(gap => gap.from <= event.at + 33.4 && gap.at >= event.at - 16.7);
    const frameMatched = overlapping.filter(gap => gap.beforeTick !== undefined && gap.afterTick !== undefined &&
      gap.beforeTick <= event.playTick && gap.afterTick >= event.lastPresented);
    return { ...event, nextTick: next?.firstTick, sourcePts: packet?.pts, sourceId: next?.sourceId,
      noReplyYet: next ? next.receivedAt > event.at : undefined,
      sourceCallbackGapMs: beforeCapture && afterCapture && round(afterCapture.at - beforeCapture.at),
      sourcePtsGapMs: beforeCapture && afterCapture && round(afterCapture.pts - beforeCapture.pts),
      appendGapMs: next && previous && round(next.at - previous.at),
      replyGapMs: next && previous && round(next.receivedAt - previous.receivedAt),
      appendAfterWaitMs: next && round(next.at - event.at),
      socketToHostMs: packet?.socketToBackendMs, captureToHostMs: packet?.captureToBackendMs,
      hostProcessingMs: packet?.nativeMs, hostInputQueueMs: native?.[3], hostOutputQueueMs: packet?.backendQueueMs,
      hostWriteMs: native?.[1], hostSendToSocketMs: packet?.wsToChromeMs,
      displayGaps: overlapping.map(gap => gap.gapMs), frameMatchedGaps: frameMatched };
  });
  return { samples: samples.length, callbackSamples: rows.length,
    p95Ms: Object.fromEntries(Object.keys(samples[0] ?? {}).map(key => [key, metric(samples, row => row[key])])),
    matchedPresents: measuredPresents.length,
    matchedPresentP95Ms: Object.fromEntries(['captureToDisplay', 'resourceToDisplay', 'expectedToDisplay'].map(key => [key, metric(measuredPresents, row => row[key])])),
    aligned: { waits: frameWaits, longGaps,
      matchedLongGaps: longGaps.filter(gap => gap.beforeTick !== undefined && gap.afterTick !== undefined).length,
      matchedLongGapsSkippingFrame: longGaps.filter(gap => gap.afterTick - gap.beforeTick > 90000 / (2 * (run.sourceFps ?? 60)) * 1.5).length } };
}

async function runStats(dir) {
  const run = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8'));
  const { start, finish, sourceFps = 60 } = run;
  const { profile, counters } = finish.report;
  const [fromPts, untilPts] = run.sourceWindow ?? [5.5, 14.5];
  const clipSeconds = untilPts - fromPts;
  const ingress = profile.ingress.filter(([pts]) => pts >= fromPts && pts < untilPts);
  const rates = ingress.map(row => row[1]);
  const slots = new Set(ingress.map(([pts]) => Math.round(pts * sourceFps)));
  let longest = 0, current = 0;
  for (let slot = Math.round(fromPts * sourceFps); slot < Math.round(untilPts * sourceFps); ++slot) {
    current = slots.has(slot) ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  const capture = profile.capture.filter(row => row.pts >= fromPts * 1000 && row.pts < untilPts * 1000);
  const transport = profile.transport.filter(row => row.first && row.pts >= fromPts * 1000 && row.pts < untilPts * 1000);
  const packets = new Map(transport.map(row => [row.packetId, row]));
  const sends = profile.serverSends.filter(row => packets.has(row[0]));
  const reads = sends.flatMap(row => {
    const trace = row[9];
    if (!trace?.readChunks) return [];
    const socketToHostMs = packets.get(row[0]).socketToBackendMs;
    return [{ ...trace, sendToFirstMs: socketToHostMs - trace.readSpanMs,
      sendToArmMs: socketToHostMs - trace.armedBeforeLastMs }];
  });
  const payloadRate = key => transport.length && transport.every(row => Number.isFinite(row[key]))
    ? round(transport.reduce((sum, row) => sum + row[key], 0) / clipSeconds / 1e6) : null;
  const hostToPage = row => row.wsToChromeMs + row.returnPortMs + row.materializeMs + row.deliveryWaitMs;
  const mse = profile.mse.filter(row => row.at >= start.now && row.at < finish.now);
  const firstMse = mse[0], lastMse = mse.at(-1);
  const changes = (after, before) => Object.fromEntries(Object.entries(after).filter(([key]) => Number.isFinite(before[key]))
    .map(([key, value]) => [key, value - before[key]]));
  const csv = await readFile(join(dir, 'present.csv'), 'utf8');
  const chains = displayChains(csv, run);
  return {
    dir, transport: finish.report.transport, sourceFps, size: finish.size,
    targetLeadMs: run.leadOverride ?? finish.report.media.targetLeadMs,
    startupLeadMs: finish.report.media.startupLeadMs,
    captureCounters: changes(counters, start.report.counters),
    sourceQuality: changes(finish.sourceQuality, start.sourceQuality),
    payloadMBps: { uplink: payloadRate('inputPayloadBytes'), downlink: payloadRate('payloadBytes') },
    ingress: { clipSeconds, accepted: slots.size, expected: Math.round(untilPts * sourceFps) - Math.round(fromPts * sourceFps), ratePerSourceSecond: round(slots.size / clipSeconds),
      ratePerWallSecond: rate(rates), longestConsecutiveFrames: longest, interArrivalP95: p95(intervals(rates)) },
    latencyP95Ms: {
      capture: p95(capture.map(row => row.captureMs)), readback: p95(capture.map(row => row.copyMs)),
      readbackCall: metric(capture, row => row.copyCallMs),
      readbackAfterCall: metric(capture, row => row.copyMs - row.copyCallMs),
      retainedWait: p95(capture.filter(row => row.captureWaitMs > 0).map(row => row.captureWaitMs)),
      sendSlotWait: p95(capture.map(row => row.sendWaitMs)),
      pageToSocket: metric(transport, row => row.uploadPortMs),
      socketSendCall: metric(transport, row => row.socketSendMs),
      socketToBackendReceived: metric(transport, row => row.socketToBackendMs),
      captureToBackendReceived: p95(transport.map(row => row.captureToBackendMs)),
      receivedToAdmission: p95(ingress.map(row => row[2] - row[1])),
      hostSendToPage: metric(transport, hostToPage),
      hostWrite: metric(sends, row => row[1]),
      hostInputQueue: metric(sends, row => row[3]),
      sharedInputCopy: metric(sends, row => row[8]),
      hostOutputQueue: metric(transport, row => row.backendQueueMs),
      vfg: p95(transport.map(row => row.vfgMs)), backendToPage: p95(transport.map(row => row.backendToPageMs)),
      captureToMseExpectedDisplay: p95(mse.map(row => row.captureToDisplayMs)),
      captureToPage: metric(mse, row => row.receivedAt - row.capturedAt),
      pageToAppendStart: metric(mse, row => row.appendStart - row.receivedAt),
      appendStartToUpdateEnd: metric(mse, row => row.appendedAt - row.appendStart),
      pageToMseAppend: metric(mse, row => row.receiveToAppendMs),
      mseAppendToExpected: metric(mse, row => row.appendToDisplayMs),
      decoderProcessing: metric(mse, row => row.decodeMs),
      compositorToExpected: metric(mse, row => row.expectedDisplayTime - row.presentationTime),
    },
    tailMs: {
      captureToHost: tail(transport.map(row => row.captureToBackendMs)),
      socketToHost: tail(transport.map(row => row.socketToBackendMs)),
      hostWrite: tail(sends.map(row => row[1])),
      hostSendToPage: tail(transport.map(hostToPage)),
      sourceCallbackGap: tail(intervals(capture.map(row => row.at))),
      replyGap: tail(intervals(transport.map(row => row.at))),
    },
    socketReads: reads.length ? {
      samples: reads.length, armedAfterSend: reads.filter(row => row.sendToArmMs > 0).length,
      chunkCountP95: metric(reads, row => row.readChunks),
      sendToFirstMs: tail(reads.map(row => row.sendToFirstMs)),
      firstToLastMs: tail(reads.map(row => row.readSpanMs)),
      maxIntraMessageGapMs: tail(reads.map(row => row.maxChunkGapMs)),
    } : null,
    mse: { waits: finish.report.media.waits - start.report.media.waits, dropped: finish.report.media.dropped - start.report.media.dropped,
      catchUps: finish.report.media.catchUps - start.report.media.catchUps, leadP95: metric(mse, row => row.bufferLeadMs),
      acceleratedSamples: mse.filter(row => row.playbackRate > 1).length,
      callbacksFps: round((counters.drawn - start.report.counters.drawn) * 1000 / (finish.now - start.now)),
      compositorFps: mse.length > 1 ? round(1000 * (lastMse.presentedFrames - firstMse.presentedFrames) / (lastMse.at - firstMse.at)) : null },
    mseTrace: await summarizeMseTrace(dir, run, mse, chains[0]),
    display: chains.map(summarizeDisplay),
  };
}

const dirs = process.argv.slice(2);
if (!dirs.length) throw Error('Usage: node tools/summarize-uplink.mjs <report-dir> [...]');
console.log(JSON.stringify(await Promise.all(dirs.map(runStats)), null, 2));
