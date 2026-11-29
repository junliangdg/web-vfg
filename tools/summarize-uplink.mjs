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
    const timing = { captureToDisplay: displayed - row.capturedAt, resourceToDisplay: displayed - selectedResource,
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
  return { samples: samples.length, callbackSamples: rows.length,
    p95Ms: Object.fromEntries(Object.keys(samples[0] ?? {}).map(key => [key, metric(samples, row => row[key])])),
    matchedPresents: measuredPresents.length,
    matchedPresentP95Ms: Object.fromEntries(Object.keys(measuredPresents[0] ?? {}).map(key => [key, metric(measuredPresents, row => row[key])])) };
}

async function runStats(dir) {
  const run = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8'));
  const { start, finish, sourceFps = 60 } = run;
  const { profile, counters } = finish.report;
  const fromPts = 5.5, untilPts = 14.5, clipSeconds = untilPts - fromPts;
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
  const mse = profile.mse.filter(row => row.at >= start.now && row.at < finish.now);
  const firstMse = mse[0], lastMse = mse.at(-1);
  const changes = (after, before) => Object.fromEntries(Object.entries(after).filter(([key]) => Number.isFinite(before[key]))
    .map(([key, value]) => [key, value - before[key]]));
  const csv = await readFile(join(dir, 'present.csv'), 'utf8');
  const chains = displayChains(csv, run);
  return {
    dir, targetLeadMs: run.leadOverride ?? finish.report.media.targetLeadMs,
    startupLeadMs: finish.report.media.startupLeadMs,
    captureCounters: changes(counters, start.report.counters),
    sourceQuality: changes(finish.sourceQuality, start.sourceQuality),
    ingress: { clipSeconds, accepted: slots.size, expected: Math.round(untilPts * sourceFps) - Math.round(fromPts * sourceFps), ratePerSourceSecond: round(slots.size / clipSeconds),
      ratePerWallSecond: rate(rates), longestConsecutiveFrames: longest, interArrivalP95: p95(intervals(rates)) },
    latencyP95Ms: {
      capture: p95(capture.map(row => row.captureMs)), readback: p95(capture.map(row => row.copyMs)),
      retainedWait: p95(capture.filter(row => row.captureWaitMs > 0).map(row => row.captureWaitMs)),
      captureToBackendReceived: p95(transport.map(row => row.captureToBackendMs)),
      receivedToAdmission: p95(ingress.map(row => row[2] - row[1])),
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
