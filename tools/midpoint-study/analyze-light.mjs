import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';

// One standalone browser per pass. Keep the control and trial separate even
// when pooling the small number of tail events for mechanism diagnostics.
const round=x=>+x.toFixed(3);
const sum=a=>a.reduce((n,x)=>n+x,0);
const stats=a=>{
  assert.ok(a.every(Number.isFinite));
  const sorted=a.toSorted((a,b)=>a-b);
  return sorted.length ? [.5,.95,.99,1].map(q=>round(sorted[Math.ceil(sorted.length*q)-1])) : [];
};
const totals=(a,fields)=>Object.fromEntries(fields.map(k=>[k,round(sum(a.map(x=>x[k])))]));
const distribution=(a,fields)=>Object.fromEntries(fields.map(k=>[k,stats(a.map(x=>x[k]))]));
const inside=pts=>pts>=5500 && pts<14500;
const overlap=(a,b,c,d)=>Math.max(0,Math.min(b,d)-Math.max(a,c));
// Sorted intervals in page ms. Clip nested tasks before summing.
function union(rows,a,b) {
  let left=a,total=0;
  for (const x of rows) {
    if (x.start>=b) break;
    if (x.end<=left) continue;
    total+=overlap(left,b,x.start,x.end);
    left=Math.max(left,x.end);
  }
  return total;
}
function tcpSummary(rows) {
  return {n:rows.length,...distribution(rows,['down','queued','write','rwin','cwnd','after','busy','gc']),
    total:totals(rows,['down','write','rwin','cwnd','retransmitted','after','busy','gc']),
    queuedOver1:rows.filter(x=>x.queued>1).length,writeHalf:rows.filter(x=>x.write>=x.down*.5).length,
    windowHalf:rows.filter(x=>x.rwin>=x.down*.5).length,windowPositive:rows.filter(x=>x.rwin>0).length,
    gcOver1:rows.filter(x=>x.gc>1).length};
}
function analyze(name) {
  const dir='build/midpoint/'+name+'/';
  const read=file=>JSON.parse(readFileSync(dir+file+'.json','utf8'));
  const run=read('run'),p=run.finish.report.profile,display=read('display').results;
  assert.ok(run.strictCsp && run.sourceFps===60 && run.readbackSlots===2 && run.testUpload==='registered');
  assert.equal(run.finish.status,undefined);
  assert.equal(run.finish.report.counters.resets,run.start.report.counters.resets);
  assert.equal(display.direct,display.groups);
  const transport=p.transport.filter(t=>inside(t.pts)), chunks=p.decodes.filter(d=>inside(d.anchor));
  assert.deepEqual(chunks.map(x=>x.anchor),transport.filter(t=>t.count===2).map(t=>t.pts));
  assert.ok(chunks.every(x=>x.detached===(run.side==='V')));
  const events=read('mse-trace').traceEvents;
  const marks=events.filter(x=>x.name==='webvfg-display-clock');
  assert.equal(marks.length,1);
  const [mark]=marks,origin=mark.ts/1000-run.anchor;
  assert.ok(!events.some(x=>x.name==='V8.GC_OBJECT_DUMP_STATISTICS' || x.cat?.includes('v8.gc_stats')));
  const main=events.filter(x=>x.pid===mark.pid && x.tid===mark.tid && x.ph==='X').map(x=>({
    start:x.ts/1000-origin,end:(x.ts+x.dur)/1000-origin,ms:x.dur/1000,name:x.name,
    fn:x.args?.src_func ?? x.args?.data?.functionName,src:x.args?.src_file,cpu:x.tdur/1000
  })).sort((a,b)=>a.start-b.start);
  const boundary=pts=>{
    const a=p.source.findLast(x=>x.pts<=pts),b=p.source.find(x=>x.pts>=pts);
    assert.ok(a && b && b.pts-a.pts<100 && a.epoch===b.epoch);
    return a===b ? a.at : a.at+(b.at-a.at)*(pts-a.pts)/(b.pts-a.pts);
  };
  const from=boundary(5500),to=boundary(14500);
  const within=x=>x.start>=from && x.start<to;
  const tasks=main.filter(x=>x.name==='ThreadControllerImpl::RunTask');
  const major=main.filter(x=>x.name==='MajorGC');
  const marksGC=events.filter(x=>x.name==='V8.GCIncrementalMarkingStart' && x.pid===mark.pid && x.tid===mark.tid)
    .map(x=>({start:x.ts/1000-origin,...x.args.value})).sort((a,b)=>a.start-b.start);
  const minor=main.filter(x=>x.name==='MinorGC');
  const sweep=tasks.filter(x=>x.fn?.includes('cppgc::internal::Sweeper'));
  const calls=main.filter(x=>x.name==='v8.callFunction');
  const gc=[...major,...minor,...sweep].sort((a,b)=>a.start-b.start);
  const gcAndCalls=[...gc,...calls].sort((a,b)=>a.start-b.start);
  const sync=p.capture.flatMap(c=>{
    const start=c.sentAt-c.portSendMs,pack=c.packStartedAt??start-c.packMs;
    return [{start:pack,end:Math.min(start,pack+c.packMs)},{start,end:c.sentAt}];
  }).sort((a,b)=>a.start-b.start);
  assert.ok(major.length && calls.length && sweep.length && tasks.length);
  const metrics=(a,b)=>({busy:union(tasks,a,b),major:union(major,a,b),minor:union(minor,a,b),sweep:union(sweep,a,b),
    js:union(calls,a,b),sync:union(sync,a,b),callbacks:calls.filter(x=>x.start>=a&&x.start<b).length});
  const cycles=major.filter(within).map(x=>{
    const trigger=marksGC.findLast(m=>m.start<=x.start);
    assert.ok(trigger && x.start-trigger.start<100);
    const before=metrics(x.start-20,x.start),post=metrics(x.end,x.end+20),later=metrics(x.end+40,x.end+60);
    const callbacks=calls.filter(c=>c.start>=x.end&&c.start<x.end+20).map(c=>({
      fn:c.fn||'(anonymous)',ms:c.ms,delay:c.start-x.end,sync:union(sync,c.start,c.end)}));
    const next=major.find(y=>y.start>x.end && within(y));
    return {at:x.start,ms:x.ms,before,post,later,callbacks,trigger,next:next?.start-x.start};
  });
  const gaps=read('contention').rows.flatMap(({u})=>u.gaps.filter(g=>g.other>=6).map(g=>{
    const a=g.endAt-g.ms,b=g.endAt;
    const prev=major.findLast(x=>x.end<=b);
    const label=prev && overlap(a,b,prev.end,prev.end+20)>g.ms/2;
    const costs=metrics(a,b);
    const blocks=tasks.filter(x=>overlap(a,b,x.start,x.end)>.5).map(x=>({fn:x.fn,src:x.src,
      ms:x.ms,cpu:x.cpu,overlap:overlap(a,b,x.start,x.end)}));
    const callbacks=calls.filter(x=>overlap(a,b,x.start,x.end)>.5).map(x=>({fn:x.fn||'(anonymous)',
      ms:x.ms,overlap:overlap(a,b,x.start,x.end),sync:union(sync,x.start,x.end)}));
    const dominant=blocks.find(x=>x.overlap>g.ms/2);
    const task=dominant?.fn?.includes('cppgc::internal::Sweeper') ? 'cppgc' : dominant?.fn ?? 'other';
    return {...g,pts:u.pts,...costs,afterMajor:!!label,calls:callbacks,blocks,task,
      covered:union(gcAndCalls,a,b),after:prev && a-prev.end};
  }));
  const server=new Map(p.serverSends.map(x=>[x[0],x]));
  const previous=new Map(p.transport.map(t=>[t.packetId+1,t]));
  const tcp=transport.map(t=>{
    const row=server.get(t.packetId),details=row[10],timing=details.socketTiming;
    assert.ok(details.directInput && timing && Math.abs(timing.done-timing.write-row[1])<.01);
    const {rwinMs:rwin,cwndMs:cwnd,retransmitted}=timing;
    assert.ok([rwin,cwnd,retransmitted].every(x=>Number.isFinite(x)&&x>=0));
    const a=t.hostSendAt,b=t.at,write=row[1],after=b-a-write;
    // Signed. The page can receive the entire payload before the async write callback.
    assert.ok(Math.abs(t.backendQueueMs+write+after-t.backendToPageMs)<.25);
    const prior=server.get(t.packetId-1)?.[10].socketTiming;
    const waitPrior=prior ? overlap(a-t.backendQueueMs,a,prior.write-origin,prior.done-origin) : 0;
    assert.ok(Math.abs(timing.write-origin-a)<.3);
    const prev=previous.get(t.packetId);
    assert.ok(prev && prev.epoch===t.epoch && prev.generation===t.generation);
    return {pts:t.pts,id:t.packetId,pair:t.count===2,afterHole:t.count===2 && prev.count===1,
      mib:(t.payloadBytes-24)/2**20,waitPrior,priorRwin:prior?.rwinMs,
      down:t.backendToPageMs,queued:t.backendQueueMs,write,after,rwin,cwnd,retransmitted,
      depth:details.outputQueueDepth,busy:union(tasks,a,b),gc:union(gc,a,b),sync:union(sync,a,b),
      writeBusy:union(tasks,a,a+write),writeGc:union(gc,a,a+write),
      rtt:t.rttMs,clean:union(gc,t.capturedAt,b)===0};
  });
  const tail=tcp.toSorted((a,b)=>b.down-a.down).slice(0,Math.ceil(.01*tcp.length));
  const fields=['busy','major','minor','sweep','js','sync','callbacks'];
  const summary={name,side:run.side,groups:transport.length,chunks:chunks.length,detached:chunks.filter(x=>x.detached).length,
    chunk:stats(chunks.map(x=>x.chunkMs)),totalChunk:round(sum(chunks.map(x=>x.chunkMs))),
    major:stats(cycles.map(x=>x.ms)),n:cycles.length,majorTotal:round(sum(cycles.map(x=>x.ms))),
    sweep:stats(sweep.filter(within).map(x=>x.ms)),sweepTotal:round(union(sweep,from,to)),
    windows:Object.fromEntries(['before','post','later'].map(k=>[k,totals(cycles.map(c=>c[k]),fields)])),
    gaps:{n:gaps.length,post:gaps.filter(x=>x.afterMajor).length,...totals(gaps,['ms','other',...fields]),
      max:stats(gaps.map(x=>x.other)).at(-1)},tcp:tcpSummary(tcp),tail:tcpSummary(tail)};
  const clean=tcp.filter(x=>x.clean).map(x=>({pts:x.pts,count:x.pair?2:1,rtt:x.rtt,down:x.down}));
  writeFileSync(dir+'pauses.json',JSON.stringify({summary,cycles,gaps,tcp,tail,clean},null,2));
  console.log(JSON.stringify(summary));
  return {summary,cycles,gaps,tcp,tail};
}
const runs=process.argv.slice(2).map(analyze);
if (runs.length===4) {
  assert.equal(runs.map(r=>r.summary.side).join(''),'JVVJ');
  const tcp=runs.flatMap(r=>r.tcp),tail=runs.flatMap(r=>r.tail);
  const slow=tcp.filter(x=>x.write>=10),backlog=tail.filter(x=>x.queued>1);
  const sizes=Object.entries(Object.groupBy(tcp.filter(x=>x.pair),x=>Math.floor(x.mib)))
    .map(([mib,rows])=>({mib,n:rows.length,slow:rows.filter(x=>x.write>=10).length,write:stats(rows.map(x=>x.write))}));
  const gaps=runs.flatMap(r=>r.gaps),cycles=runs.flatMap(r=>r.cycles);
  const counts=(rows,key)=>Object.fromEntries(Object.entries(Object.groupBy(rows,key)).map(([k,v])=>[k,v.length]));
  const summary={groups:tcp.length,cycles:cycles.length,major:stats(cycles.map(x=>x.ms)),
    triggers:counts(cycles,x=>x.trigger.reason),task:counts(gaps,g=>g.task),sizes,
    gapAfterMajor:gaps.filter(g=>g.after>=0 && g.after+g.ms<=20).length,
    queuedBehindPrior:tcp.filter(t=>t.queued>1 && t.waitPrior>=.9*t.queued).length,
    afterHole:tcp.filter(x=>x.afterHole).length,largeAfterHole:tcp.filter(x=>x.afterHole && x.mib>=3).length,
    slowAfterHole:slow.filter(t=>t.afterHole).length,slowDepthOne:slow.filter(t=>t.depth===1).length,
    interval:runs.map(r=>stats(r.cycles.map(x=>x.next).filter(Number.isFinite))),
    windows:Object.fromEntries(['before','post','later'].map(k=>[k,totals(cycles.map(c=>c[k]),['busy','js','sweep','sync','callbacks'])])),
    gaps:{count:gaps.length,after:stats(gaps.map(g=>g.after)),sweep:gaps.filter(g=>g.sweep>g.ms/2).length,
      js:gaps.filter(g=>g.js>g.ms/2).length,totals:totals(gaps,['ms','other','busy','sweep','js','covered','sync'])},
    tail:tcpSummary(tail),backlog:backlog.map(x=>[x.queued,x.waitPrior,x.priorRwin]),
    slow:tcpSummary(slow),slowWrite:totals(slow,['writeBusy','writeGc']),
    slowWindow:slow.filter(x=>x.rwin>=x.write/2).length,slowNoGC:slow.filter(x=>x.writeGc===0).length,
    slowMainUnderHalf:slow.filter(x=>x.writeBusy<x.write/2).length,all:tcpSummary(tcp)};
  writeFileSync('build/midpoint/'+runs[0].summary.name+'/diagnostic-summary.json',JSON.stringify(summary,null,2));
  console.log(JSON.stringify(summary));
}
