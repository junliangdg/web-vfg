import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { readbackMatcher } from '../trace-4k-readback.mjs';

const round = n => +n.toFixed(3);
const idx = ms => Math.round(ms * .06);
const key = x => idx(x.pts);
const by = (list, k) => new Map(list.map(row => [row[k],row]));
const mean = list => list.length && list.every(Number.isFinite) ? round(list.reduce((a,b)=>a+b,0)/list.length) : null;
function stats(values) {
  const a = values.filter(Number.isFinite).sort((a,b)=>a-b);
  return a.length ? [.5,.95,.99,1].map(q=>round(a[Math.ceil(q*a.length)-1])) : [];
}
const spans = ['slot','readQueue','priorBusy','queueResidual','thread','planes','planeCpu','planeOther',
  'sourceOutputAge','resume','copy','toCopy','head','wait','beforePack','pack','handoff','send','toSent','prior','remaining','up','ack',
  'first','span','chunkGap','host','down','rtt','firstMiB','packMiB','sendMiB','afterMiB','polls'];
function analyze(name) {
  const dir = 'build/midpoint/' + name + '/';
  const read = file => JSON.parse(readFileSync(dir + file + '.json','utf8'));
  const r = read('run'), f = r.finish.report, p = f.profile;
  assert.equal(r.sourceFps,60);
  assert.deepEqual(r.start.size,[3840,2160]);
  assert.equal(r.readbackSlots,2);
  assert.equal(f.counters.resets,r.start.report.counters.resets);
  const events = read('mse-trace').traceEvents;
  const marks = events.filter(e=>e.name === 'webvfg-display-clock');
  assert.equal(marks.length,1);
  const [mark] = marks, offset = mark.ts / 1000 - r.anchor;
  const trace = readbackMatcher(events,mark,r);
  const gpu = events.filter(e=>e.pid===r.gpuPid && e.ph==='X');
  const planes = gpu.filter(e=>e.name==='RasterDecoderImpl::DoReadbackARGBImagePixelsINTERNAL');
  const outputs = gpu.filter(e=>e.name==='MojoVideoDecoderService::OnDecoderOutput' &&
    e.args.video_frame?.includes('range:LIMITED') && e.args.video_frame.includes('natural_size:3840x2160 '))
    .sort((a,b)=>a.ts-b.ts);
  const outputByTime = new Map(outputs.map((e,i)=>[idx(Number(/timestamp:(\d+)/.exec(e.args.video_frame)[1])/1000),i]));
  assert.equal(outputByTime.size, outputs.length);
  const layer = kind => {
    const pts = new Map();
    for (const e of events) {
      if (e.pid !== mark.pid || e.name !== kind || !e.args.frame?.includes('range:LIMITED') ||
          !e.args.frame.includes('natural_size:3840x2160 ')) continue;
      const k = idx(Number(/timestamp:(\d+)/.exec(e.args.frame)[1])/1000);
      if (pts.has(k) && kind !== 'VideoRendererImpl::Render') assert.fail('Ambiguous source stamp ' + k);
      pts.set(k,Math.min(pts.get(k) ?? Infinity, e.ts / 1000 - offset));
    }
    return pts;
  };
  const decoded = layer('MojoVideoDecoder::OnVideoFrameDecoded'), render = layer('VideoRendererImpl::Render');
  const selected = layer('VideoFrameCompositor::SetCurrentFrame');
  const callbacks = new Map(p.source.map(s=>[key(s),s]));
  const sent = new Map(p.capture.map(c=>[key(c),c]));
  const phase = stats([...selected].filter(([k])=>k>=330 && k<870).map(([k,at])=>at-k*1000/60))[0];
  const frames = [];
  for (let k=330; k<870; k++) {
    const cb = callbacks.get(k), at = cb?.at + cb?.dispatchMs;
    const busy = cb && p.capture.filter(c=>c.copyStartedAt<=at && c.sentAt>at);
    const next = selected.get(k+1);
    const i = outputByTime.get(k), current = outputs[i], prior = outputs[i-1], later = outputs[i+1];
    assert.ok(current && prior && later && prior.tid===current.tid && later.tid===current.tid);
    // Output notifications share a GPU process thread with the raster reads.
    // This intersection does not measure physical decoder execution time.
    const raster = planes.filter(e=>e.tid===current.tid && e.ts < current.ts && e.ts+e.dur > prior.ts)
      .reduce((ms,e)=>ms+(Math.min(e.ts+e.dur,current.ts)-Math.max(e.ts,prior.ts))/1000,0);
    frames.push({k,decoded:decoded.has(k),render:render.has(k),selected:selected.has(k),
      before:(current.ts-prior.ts)/1000,after:(later.ts-current.ts)/1000,raster,
      callback:!!cb,sent:sent.has(k),sourceLead:phase+k*1000/60-decoded.get(k),
      toSelection:(selected.get(k) ?? next) - decoded.get(k),
      callbackDelay:cb?.dispatchMs,slots:cb?.slots ?? busy?.length,done:cb?.done ?? busy?.filter(c=>c.copiedAt<=at).length});
  }
  const replies = by(p.transport,'sourceId'), server = by(p.serverSends,0);
  const measured = ['J','K','M','F','T','V','R','W'].includes(r.side);
  const groups = [];
  for (const [i,c] of p.capture.entries()) {
    const k = key(c);
    if (k<330 || k>=870) continue;
    const prev = p.capture[i-1], t = replies.get(c.sourceId), last = replies.get(prev.sourceId), row = server.get(t.packetId);
    assert.ok(c.sharedReadback && c.format === 'NV12' && c.acceptedAt && row[10].directInput);
    assert.ok(t.pts===c.pts && t.packetId===last.packetId+1 && c.sentAt>=prev.sentAt &&
      t.hostReceivedAt>=last.hostReceivedAt && c.acceptedAt>=prev.acceptedAt && t.at>=last.at);
    const task = trace(c), socket = row[9];
    if (measured) assert.ok(socket?.readChunks && Number.isFinite(c.packBytes) && c.afterBytes >= t.inputPayloadBytes);
    const packStart = c.packStartedAt ?? c.sentAt - c.packMs - c.portSendMs, wait = c.uplinkPackWaitMs ?? 0;
    const handoff = c.sentAt-c.portSendMs-packStart-c.packMs;
    const prior = Math.max(0,last.hostReceivedAt - c.sentAt);
    const up = t.hostReceivedAt - c.sentAt;
    const host = t.hostSendAt - t.hostReceivedAt, down = t.at - t.hostSendAt;
    const head = packStart - c.copiedAt - wait;
    const slot = c.copyStartedAt - c.at;
    assert.ok(Math.abs(slot+c.copyMs+head+wait+c.packMs+handoff+c.portSendMs+up+host+down-t.rttMs)<.01);
    // A 4 ms delay while the predecessor still owns the read thread.
    // Cap it at the JS completion, which would itself wake the pending slot.
    const defer = Math.min(4,Math.max(0,prev.copiedAt - c.copyStartedAt));
    const cost = task && Math.max(0,defer - Math.max(0,task.priorBusy));
    const callbackDuring = (start,ms) => p.source.some(s=>s.at+s.dispatchMs > start && s.at+s.dispatchMs < start+ms);
    const displaced = callbackDuring(c.copyStartedAt,defer);
    const gapDetails = socket?.gaps.map(([end,ms,bytes])=>{
      const finish = t.hostReceivedAt-socket.readSpanMs+end, begin = finish-ms;
      const overlap = u => {
        const send = u.sentAt-u.portSendMs, pack = u.packStartedAt ?? send-u.packMs;
        const duration = (a,b) => Math.max(0,Math.min(b,finish)-Math.max(a,begin));
        return duration(pack,pack+u.packMs)+duration(send,u.sentAt);
      };
      const other = p.capture.filter(u=>u.sourceId>c.sourceId && u.sentAt>begin && (u.packStartedAt ?? u.sentAt-u.packMs-u.portSendMs)<finish);
      return {ms,bytes,same:overlap(c),later:other.reduce((v,u)=>v+overlap(u),0)};
    });
    assert.ok(!gapDetails || gapDetails.length<32, 'Truncated gap list');
    groups.push({k,pts:c.pts,slot,readQueue:task?.readQueue,priorBusy:task?.priorBusy,
      queueResidual:task?.queueResidual,thread:task?.thread,planes:task?.planes,planeCpu:task?.planeCpu,
      planeOther:task?.planeOther,sourceOutputAge:task?.sourceOutputAge,resume:task?.resume,
      copy:c.copyMs,toCopy:c.copiedAt-c.at,head,wait,beforePack:head+wait,pack:c.packMs,handoff,send:c.portSendMs,
      toSent:c.sentAt-c.at,prior,remaining:up-prior,callbackAfterSend:callbackDuring(c.sentAt,4),
      up,ack:c.acceptedAt-c.sentAt,first:up-socket?.readSpanMs,span:socket?.readSpanMs,
      chunkGap:socket?.maxChunkGapMs,chunkCount:socket?.readChunks,depth:socket?.queueDepth,gapDetails,
      armedAfterPrevious:t.hostReceivedAt-last.hostReceivedAt-socket?.armedBeforeLastMs,
      host,down,rtt:t.rttMs,firstMiB:c.firstBytes/1048576,packMiB:c.packBytes/1048576,sendMiB:c.sendBytes/1048576,
      afterMiB:c.afterBytes/1048576,polls:measured ? (c.packPolls ?? 0) : undefined,checks:c.packChecks,
      defer,cost,displaced});
  }
  function summary(from,to) {
    const inside = row => row.k>=from && row.k<to;
    const src = frames.filter(inside), rows = groups.filter(inside);
    const skipped = src.filter(x=>x.decoded && !x.selected), passed = src.filter(x=>x.selected);
    const lost = src.filter(x=>x.callback && !x.sent);
    const paired = rows.filter(x=>Number.isFinite(x.priorBusy));
    const slow = rows.toSorted((a,b)=>b.rtt-a.rtt).slice(0,5);
    const high = rows.filter(x=>x.packMiB>=2);
    const total = k => measured ? rows.reduce((n,x)=>n+x[k],0) : null;
    const gaps = rows.flatMap(x=>x.gapDetails ?? []);
    const sum = (list,k) => round(list.reduce((a,x)=>a+x[k],0));
    const supply = list => ({previous:stats(list.map(x=>x.before)),overlap:stats(list.map(x=>x.raster)),
      after:stats(list.map(x=>x.after)),late:list.filter(x=>x.sourceLead<0).length,
      burst:list.filter(x=>x.after<5).length,delayed:list.filter(x=>x.before>25).length,
      delayedBusy:list.filter(x=>x.before>25 && x.raster>15).length});
    const coverage = ['decoded','render','selected','callback','sent'].map(k=>src.filter(x=>x[k]).length);
    assert.equal(coverage.at(-1),rows.length);
    return {coverage,missingCallback:src.filter(x=>x.selected&&!x.callback).length,
      sentWithoutCallback:src.filter(x=>x.sent&&!x.callback).length,
      selected:supply(passed),skipped:supply(skipped),
      chunks:measured && {maxDepth:Math.max(...rows.map(x=>x.depth)),arm:stats(rows.map(x=>x.armedAfterPrevious)),
        gaps:gaps.length,span:sum(gaps,'ms'),same:sum(gaps,'same'),later:sum(gaps,'later')},
      selectedLead:stats(passed.map(x=>x.sourceLead)),skippedLead:stats(skipped.map(x=>x.sourceLead)),
      noSend:lost.length,full:lost.filter(x=>x.slots===2).length,bothReading:lost.filter(x=>x.slots===2&&!x.done).length,
      matched:paired.length,delay4:{affected:paired.filter(x=>x.defer>0).length,
        originalCopy:stats(paired.map(x=>x.copy)),copy:stats(paired.map(x=>x.copy-x.defer+x.cost)),
        originalTotal:stats(paired.map(x=>x.toCopy)),total:stats(paired.map(x=>x.toCopy+x.cost)),
        replaceRisk:paired.filter(x=>x.displaced).length},
      polls:total('polls'),checks:total('checks'),startedHigh:measured ? rows.filter(x=>x.firstMiB>=2).length : null,
      high:measured ? high.length : null,highRtt:stats(high.map(x=>x.rtt)),lowRtt:stats(rows.filter(x=>x.packMiB<2).map(x=>x.rtt)),
      // Screen an extra 4 ms hold at the existing cap without assuming it
      // changes network progress or guarantees a replacement.
      extraHold:measured && {atCap:high.filter(x=>x.wait>=16).length,
        behind:high.filter(x=>x.prior>=4).length,nextCallback:high.filter(x=>x.callbackAfterSend).length},
      outsidePeak:stats(rows.filter(x=>x.k<678 || x.k>=708).map(x=>x.rtt)),
      stats:Object.fromEntries(spans.map(k=>[k,stats(rows.map(x=>x[k]))])),
      slowPts:slow.map(x=>round(x.pts)),slowMean:Object.fromEntries(spans.map(k=>[k,mean(slow.map(x=>x[k]))]))};
  }
  const full = summary(330,870), peak = summary(678,708);
  writeFileSync(dir + 'pressure.json',JSON.stringify({full,peak,frames,groups},null,2));
  console.log(JSON.stringify({name,coverage:full.coverage,peak:peak.coverage,missed:full.missingCallback,
    unsent:full.noSend,bothReading:full.bothReading,full:full.full,polls:full.polls,high:full.high,delay4:full.delay4}));
}
for (const name of process.argv.slice(2)) analyze(name);
