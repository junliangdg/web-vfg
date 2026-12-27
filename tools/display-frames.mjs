// For the local fixture only: limited-range source, full-range HEVC
// output, a single continuous playback epoch and one visible video surface.
import assert from 'node:assert/strict';

const round = n => +n.toFixed(3);
const tickOf = stamp => Math.round(stamp * .09);
const one = rows => rows.length === 1 ? rows[0] : undefined;
const frameStamp = e => Number(/timestamp:(\d+) /.exec(e.args?.frame)?.[1]);

function parsePresents(csv, gpuPid) {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  const columns = header.split(',');
  // PresentMon 2.6 --v1_metrics --qpc_time_ms writes QPCTime in seconds.
  // v2 CPUStartQPCTime is not the start of this Present API call.
  for (const key of ['QPCTime', 'Runtime', 'msUntilDisplayed', 'Dropped', 'SwapChainAddress', 'ProcessID', 'PresentMode']) {
    assert.ok(columns.includes(key), 'Missing PresentMon v1 column ' + key);
  }
  return lines.flatMap(line => {
    const values = line.split(',');
    const row = Object.fromEntries(columns.map((k, i) => [k, values[i]]));
    if (row.Runtime !== 'DXGI' || +row.ProcessID !== gpuPid || !/^0x[0-9a-f]+$/i.test(row.SwapChainAddress) ||
        /^0x0+$/i.test(row.SwapChainAddress)) return [];
    const ts = Number(row.QPCTime) * 1e6;
    const latency = Number(row.msUntilDisplayed);
    if (!Number.isFinite(ts)) return [];
    const displayed = row.Dropped === '0' && latency > 0 && Number.isFinite(latency)
      ? ts + latency * 1000 : undefined;
    return [{ ts, chain: row.SwapChainAddress, mode: row.PresentMode, displayed, dropped: row.Dropped === '1' }];
  }).sort((a, b) => a.ts - b.ts);
}

// A video overlay presents inside DComp. For a composited browser surface,
// Chrome can present the swap chain immediately before the DComp commit.
export function createPresentMatcher(events, gpuPid, resources, calls) {
  const gpu = events.filter(e => e.pid === gpuPid && e.ph === 'X');
  const commits = gpu.filter(e => e.name === 'DCompPresenter::Present').sort((a, b) => a.ts - b.ts);
  const surfaces = gpu.filter(e => e.name === 'DXGISwapChainImageBacking::Present');
  const overlays = gpu.filter(e => e.name === 'SwapChainPresenter::VideoProcessorBlt');
  return resource => {
    const index = commits.findIndex(c => c.ts >= resource.ts);
    if (index < 1) return;
    const c = commits[index], prev = commits[index - 1];
    if (resource.ts < prev.ts + prev.dur || c.ts - resource.ts > 5000 ||
        one(resources.filter(e => e.ts > prev.ts && e.ts <= c.ts)) !== resource) return;
    const end = c.ts + c.dur;
    const call = one(calls.filter(p => p.ts >= resource.ts && p.ts <= end));
    if (!call || commits[index + 1]?.ts <= call.ts) return;
    if (call.ts >= c.ts) return call;
    const surface = one(surfaces.filter(e => e.ts >= resource.ts && e.ts < c.ts));
    if (!surface || !(surface.dur > 0) || surface.tid === undefined || surface.tid !== c.tid ||
        surface.ts > call.ts || surface.ts + surface.dur < call.ts ||
        surface.ts + surface.dur > c.ts || c.ts - surface.ts - surface.dur > 100 ||
        overlays.some(e => e.ts >= resource.ts && e.ts <= end)) return;
    return call;
  };
}

export function displayFrames(run, { events, gpuPid, log = '' }, csv, size = '1280x720') {
  const full = e => e.args?.frame?.includes('range:FULL') && e.args.frame.includes('natural_size:' + size + ' ');
  assert.ok(!/lost|dropped events/i.test(log) && !run.delta.resets, 'Incomplete trace or playback discontinuity');
  const mark = one(events.filter(e => e.name === 'webvfg-display-clock'));
  assert.ok(mark && Number.isFinite(run.anchorTime), 'Missing or ambiguous page clock');
  const origin = mark.ts - run.anchorTime * 1000;
  const from = origin + run.start.at * 1000, to = origin + run.end.at * 1000;
  const within = t => t >= from && t < to;
  const seconds = (to - from) / 1e6;
  const renderer = events.filter(e => e.pid === mark.pid).sort((a, b) => a.ts - b.ts);
  const calls = parsePresents(csv, gpuPid);
  assert.ok(seconds > 0 && events.some(e => e.pid === gpuPid && e.name === 'DCompPresenter::Present' &&
    e.ph === 'X' && within(e.ts)) && calls.some(e => within(e.ts)),
    'No common QPC interval');
  const submits = renderer.filter(e => e.name === 'VideoFrameSubmitter::SubmitFrame' && full(e));
  const decoded = renderer.filter(e => e.name === 'MojoVideoDecoder::OnVideoFrameDecoded' && full(e));
  const selected = renderer.filter(e => e.name === 'VideoFrameCompositor::SetCurrentFrame' && full(e));
  const trackCount = list => new Set(list.filter(e => within(e.ts)).map(e => e.tid)).size;
  assert.ok(trackCount(decoded) === 1 && trackCount(submits) === 1 && trackCount(selected) === 1,
    'Missing or ambiguous full-range video track');
  const decodeTimes = Object.groupBy(decoded, frameStamp);
  const selectionTimes = Object.groupBy(selected, frameStamp);
  const submitTimes = Object.groupBy(submits, frameStamp);
  const distinct = list => new Set(list.filter(e => within(e.ts)).map(frameStamp).filter(Number.isFinite)).size;
  const resources = renderer.filter(e => e.name === 'VideoResourceUpdater::ObtainFrameResource');
  const matchPresent = createPresentMatcher(events, gpuPid, resources, calls);
  const frames = new Map();
  const cohort = new Set();
  // Include submissions lacking a corresponding resource as unknown. Use a
  // guard interval so boundary callbacks can't be mistaken for missed ones.
  const seen = new Set();
  for (const s of submits) {
    const tick = tickOf(frameStamp(s));
    if (!Number.isFinite(tick) || seen.has(tick)) continue;
    seen.add(tick);
    if (s.ts >= from + 80000 && s.ts < to - 80000) cohort.add(tick);
  }
  // Mark visibility independently of page callbacks. A resource must be nested
  // in a submission with the same timestamp, on the same renderer thread.
  for (const r of resources) {
    const stamp = r.args?.Timestamp;
    if (!Number.isFinite(stamp)) continue;
    const s = one((submitTimes[stamp] ?? []).filter(e => e.tid === r.tid && e.ts <= r.ts && e.ts + e.dur >= r.ts));
    if (!s) continue;
    const tick = tickOf(stamp);
    const frame = frames.get(tick) ?? { tick, resourceAt: (r.ts - origin) / 1000, count: 0 };
    frame.count++;
    frames.set(tick, frame);
    const decode = one(decodeTimes[stamp] ?? []);
    const select = one(selectionTimes[stamp] ?? []);
    if (!decode || !select || decode.ts > select.ts || select.ts > s.ts) continue;
    frame.call = matchPresent(r);
  }
  const windowCalls = calls.filter(c => within(c.ts));
  const relevant = calls.filter(c => within(c.ts) || within(c.displayed));
  const chains = [...new Set(relevant.map(c => c.chain))];
  const modes = [...new Set(relevant.map(c => c.mode))];
  const stable = chains.length === 1 && modes.length === 1;
  const screen = calls.filter(c => within(c.displayed));
  const unique = new Set();
  const evidence = [];
  for (const tick of cohort) if (!frames.has(tick)) frames.set(tick, { tick, count: 0 });
  for (const frame of frames.values()) {
    const { tick, resourceAt, count, call } = frame;
    const valid = stable && count === 1 && call && call.chain === chains[0] && call.mode === modes[0];
    const shown = valid && call.displayed && one(screen.filter(p => Math.abs(p.displayed - call.displayed) < 100)) === call;
    if (shown) unique.add(tick);
    if (!cohort.has(tick)) continue;
    const status = shown ? 'shown' : valid && call.dropped ? 'dropped' : 'unknown';
    evidence.push({ tick, resourceAt: count ? round(resourceAt) : undefined, status,
      displayedAt: shown ? round((call.displayed - origin) / 1000) : undefined });
  }
  // Only now join the independent evidence to the page's observations.
  const callbacks = new Set(run.events.filter(e => e[0] === 'presented').map(e => Math.round(e[4] * 90000)));
  evidence.sort((a, b) => a.tick - b.tick);
  const counts = { shown: 0, dropped: 0, unknown: 0, shownNoCallback: 0, droppedWithCallback: 0 };
  for (const row of evidence) {
    row.callback = callbacks.has(row.tick);
    counts[row.status]++;
    if (row.status === 'shown' && !row.callback) counts.shownNoCallback++;
    if (row.status === 'dropped' && row.callback) counts.droppedWithCallback++;
  }
  const times = [...new Set(screen.map(e => Math.round(e.displayed)))].sort((a, b) => a - b);
  const intervals = times.slice(1).map((t, i) => (t - times[i]) / 1000).sort((a, b) => a - b);
  const summary = { seconds: round(seconds), chains, modes, decoded: distinct(decoded), selected: distinct(selected),
    interiorTicks: cohort.size, ...counts, matchedDisplays: unique.size,
    presentCalls: windowCalls.length, droppedCalls: windowCalls.filter(c => c.dropped).length,
    // A stable Composed Flip chain can have no usable screen timestamps.
    displayEvents: times.length, displayEventFps: stable && times.length ? round(times.length / seconds) : null,
    matchedDisplayFps: unique.size ? round(unique.size / seconds) : null,
    intervalP95: stable ? intervals[Math.ceil(.95 * intervals.length) - 1] : undefined,
    intervalP99: stable ? intervals[Math.ceil(.99 * intervals.length) - 1] : undefined,
    intervalsOver30: stable ? intervals.filter(ms => ms > 30).length : undefined,
    intervalMax: stable ? intervals.at(-1) : undefined };
  return { summary, evidence };
}
