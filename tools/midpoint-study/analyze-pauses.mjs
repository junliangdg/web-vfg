import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

// All trace intervals are in microseconds on QPC. Page clock values are ms.
const base = 'build/midpoint/';
const load = (name,file) => JSON.parse(readFileSync(base+name+'/'+file+'.json','utf8'));
const round = n => +n.toFixed(3);
const sum = a => a.reduce((s,v)=>s+v,0);
function stats(a) {
  const sorted = a.toSorted((a,b)=>a-b);
  assert.ok(sorted.every(Number.isFinite));
  return a.length ? [.5,.95,.99,1].map(q=>round(sorted[Math.ceil(a.length*q)-1])) : [];
}
const gaps = name => load(name,'contention').rows.flatMap(({u})=>u.gaps.filter(g=>g.other>=6)
  .map(g=>({...g,pts:u.pts,up:u.up}))).sort((a,b)=>a.endAt-b.endAt);
const order = (a,b) => a[0]-b[0];
export function union(events,start,end) {
  let at=start, total=0;
  for (const [t,d] of events) {
    if (t>=end) break;
    const right=Math.min(t+d,end);
    total+=Math.max(0,right-Math.max(at,t));
    at=Math.max(at,right);
  }
  return total;
}
function cadence(ends,transport) {
  return ends.slice(1).map((end,i)=>({time:end-ends[i],
    mib:sum(transport.filter(t=>t.at>ends[i] && t.at<=end).map(t=>t.payloadBytes-24))/2**20}));
}
function history() {
  const names='pressure60-1-J pressure60-2-K pressure60-3-K pressure60-4-J handoff60-1-J handoff60-2-T handoff60-3-T handoff60-4-J'.split(' ');
  const all=names.flatMap(gaps);
  const periods=names.flatMap(n=>cadence(gaps(n).map(g=>g.endAt),load(n,'run').finish.report.profile.transport));
  const windows=names.flatMap(name=>{
    const run=load(name,'run'), events=load(name,'mse-trace').traceEvents;
    const mark=events.find(x=>x.name==='webvfg-display-clock');
    const onPage=x=>x.pid===mark.pid && x.tid===mark.tid;
    const main=events.filter(x=>onPage(x)&&x.name==='WidgetBase::WillBeginMainFrame').sort((a,b)=>a.ts-b.ts);
    const video=events.filter(x=>x.pid===mark.pid && x.tid!==mark.tid && x.name==='VideoFrameCompositor::UpdateCurrentFrame');
    const outputs=events.filter(x=>onPage(x)&&x.name==='VideoDecoder::Ouput');
    return gaps(name).flatMap(g=>[-40,0,40].map(shift=>{
      const b=mark.ts+(g.endAt-run.anchor+shift)*1000, a=b-g.ms*1000;
      const center=x=>x.ts>a+1000 && x.ts<b-1000;
      const prev=main.findLast(x=>x.ts<=a+1000), next=main.find(x=>x.ts>=b-1000);
      return {shift,main:main.some(center),video:video.some(center),
        decoder:outputs.some(x=>Math.min(x.ts+x.dur,b)-Math.max(x.ts,a)>=(b-a)*.8),
        span:(next.ts-prev.ts)/1000,after:(next.ts-b)/1000};
    }));
  });
  const markers=[-40,0,40].map(shift=>{
    const group=windows.filter(x=>x.shift===shift);
    return {shift,main:group.filter(x=>x.main).length,video:group.filter(x=>x.video).length,
      decoder:group.filter(x=>x.decoder).length,span:stats(group.map(x=>x.span)),after:stats(group.map(x=>x.after))};
  });
  assert.equal(all.length,85);
  return {markers,count:all.length,quiet:all.filter(g=>g.quiet).length,slow:all.filter(g=>g.up>25).length,
    residual:stats(all.map(x=>x.other)),periods:periods.length,interval:stats(periods.map(x=>x.time)),
    mib:stats(periods.map(x=>x.mib)),between60and80:periods.filter(x=>x.mib>=60&&x.mib<=80).length};
}
// Include diagnostic text frames and their wire headers even when a TCP read
// covers the end of one message and the beginning of the following one.
export function downlink(e,transport,trace,tasks,inspect) {
  const ids=new Set(e.replies.filter(x=>x[3]===2).map(x=>x[2]));
  assert.equal(ids.size,1);
  const headers=e.replies.filter(x=>ids.has(x[2])).sort(order);
  const first=headers.findIndex(x=>x[3]===2);
  const reads=e.reads.filter(x=>ids.has(x[2])).sort(order);
  let i=reads.findLastIndex(x=>x[0]<=headers[first][0]), offset=0;
  const binary=[];
  for (const [index,[ts,size,,opcode,final]] of headers.entries()) {
    if (index<first) continue;
    assert.ok(final && [1,2].includes(opcode));
    const begin=reads[i][0], start=i;
    assert.ok(ts>=begin && ts-begin<100);
    offset+=size+(size<126?2:size<=65535?4:10);
    while (offset>reads[i]?.[1]) offset-=reads[i++][1];
    if (!reads[i]) break;
    if (opcode===2) binary.push({index,size,begin,last:reads[i][0],start,end:i});
    if (offset===reads[i][1]) { i++; offset=0; }
  }
  const matches=binary.map((_,i)=>i).filter(i=>transport.every((t,j)=>{
    const f=binary[i+j];
    return f?.size===t.payloadBytes+32 && f.begin>trace(t.hostSendAt)-300 && f.last<trace(t.at)+200;
  }));
  assert.equal(matches.length,1);
  // The DevTools event can report just the final fragment length. Match the
  // whole series by message ordinal, including text messages on the same socket.
  const aligned=[];
  for (const events of Object.values(Object.groupBy(e.receives.sort(order),x=>x[2]))) {
    const head=binary[matches[0]];
    for (let i=0;i<events.length;i++) {
      if (events[i][0]<head.last || events[i][0]>trace(transport[0].at)+110) continue;
      const offset=i-head.index;
      if (transport.every((t,j)=>{
        const f=binary[matches[0]+j], rx=events[f.index+offset];
        return rx && rx[1]<=f.size && rx[0]>=f.last && rx[0]<=trace(t.at)+110;
      })) aligned.push({events,offset});
    }
  }
  assert.equal(aligned.length,1);
  const [{events,offset:shift}]=aligned;
  const rows=transport.map((t,i)=>{
    const {begin,last,index,start,end}=binary[matches[0]+i];
    const page=trace(t.at);
    const rx=events[index+shift];
    let longest=0, gapStart;
    for (let j=start;j<end;j++) {
      const a=reads[j][0],b=reads[j+1][0];
      if (b-a>longest) {
        longest=b-a;
        gapStart=a;
      }
    }
    const busy=longest ? union(tasks,gapStart,gapStart+longest) : 0;
    return {pts:t.pts,...inspect?.(gapStart,longest,last,rx[0]),
      first:(begin-trace(t.hostSendAt))/1000,span:(last-begin)/1000,
      longest:longest/1000,busy:busy/1000,
      deliver:(rx[0]-last)/1000,page:(page-rx[0])/1000};
  });
  return rows;
}
function analyze(name) {
  const read=file=>load(name,file);
  const run=read('run'), p=run.finish.report.profile, e=read('pause-events');
  assert.ok(run.strictCsp && run.sourceFps===60 && run.readbackSlots===2 && run.testUpload==='registered');
  assert.equal(run.finish.status,undefined);
  const origin=e.mark.ts/1000-run.anchor;
  const trace=ms=>(origin+ms)*1000;
  const boundary=pts=>{
    const a=p.source.findLast(x=>x.pts<=pts), b=p.source.find(x=>x.pts>=pts);
    assert.ok(a && b && b.pts-a.pts<100 && a.epoch===b.epoch);
    return trace(a===b ? a.at : a.at+(b.at-a.at)*(pts-a.pts)/(b.pts-a.pts));
  };
  const start=boundary(5500),end=boundary(14500);
  const inside=([ts])=>ts>=start && ts<end;
  const inMedia=pts=>pts>=5500 && pts<14500;
  const transport=p.transport.filter(t=>inMedia(t.pts));
  const decodes=p.decodes.filter(d=>inMedia(d.anchor));
  assert.deepEqual(decodes.map(d=>d.anchor),transport.filter(t=>t.count===2).map(t=>t.pts));
  assert.ok(decodes.every(d=>d.detached===(run.side==='V')));
  const bytes=12441612;
  const sends=e.main.filter(x=>x[2]==='WebSocketSend'&&x[5]===bytes);
  assert.equal(new Set(e.headers.map(x=>x[4])).size,1);
  const frames=[];
  let frame;
  for (const [ts,opcode,final,n] of e.headers.sort(order)) {
    if (opcode===2) frame={first:ts,size:0,parts:[]};
    if (!frame || (opcode!==2 && opcode!==0)) continue;
    frame.parts.push({ts,before:frame.size});
    frame.size+=n;
    if (final) {
      frame.last=ts;
      frames.push(frame);
      frame=null;
    }
  }
  const offsets=frames.map((_,i)=>i).filter(i=>transport.every((t,j)=>{
    const f=frames[i+j];
    return f?.size===bytes && f.first>trace(t.uploadSocketAt-1) && f.last<trace(t.hostReceivedAt+1);
  }));
  assert.equal(offsets.length,1);
  const packets=new Map(transport.map((t,i)=>{
    assert.equal(sends.filter(x=>Math.abs(x[0]-trace(t.uploadSocketAt))<300).length,1);
    return [t.pts,frames[offsets[0]+i]];
  }));
  const tasks=e.tasks.filter(x=>x[2]).sort(order), io=e.tasks.filter(x=>!x[2]&&x[4]==='IOHandler::OnIOCompleted');
  const watchers=e.watchers.filter(x=>x[2]&&x[3].endsWith('websocket_channel_impl.cc')).sort(order);
  const readers=e.watchers.filter(x=>!x[2]&&x[3].endsWith('websocket.cc'));
  const posts=new Map(), starts=new Map();
  for (const [pid,tid,ts,ph,id] of e.flow) {
    if (id==null || pid!==e.mark.pid) continue;
    if (ph==='s') {
      assert.ok(!posts.has(id));
      posts.set(id,ts);
    } else if (tid===e.mark.tid) starts.set(ts,starts.has(ts)?null:id);
  }
  const notify=tasks.filter(x=>x[5]?.endsWith('simple_watcher.cc'));
  const byTime=new Map();
  let j=0;
  for (const w of watchers) {
    while (j<notify.length && notify[j][0]<w[0]) j++;
    const task=notify[j]?.[0]===w[0]?notify[j]:notify[j-1];
    if (!task || task[0]+task[1]<w[0]+w[1]) continue;
    const posted=posts.get(starts.get(task[0]));
    if (posted<=task[0]) byTime.set(w[0],{posted,begin:task[0],queue:(task[0]-posted)/1000});
  }
  const normal=watchers.filter(inside).map(w=>byTime.get(w[0])?.queue).filter(Number.isFinite);
  const main=e.main.sort(order), named=name=>main.filter(x=>x[2]===name);
  const majors=named('MajorGC'), dumps=named('V8.GC_OBJECT_DUMP_STATISTICS');
  const sweep=tasks.filter(x=>x[4]?.includes('cppgc::internal::Sweeper'));
  const minor=named('MinorGC');
  const labels={major:majors,stats:dumps,minor,sweep,
    decoder:tasks.filter(x=>x[4]==='OnDecodeOutput'),animation:tasks.filter(x=>x[4]==='ScheduledActionSendBeginMainFrame'),
    timer:tasks.filter(x=>x[4]==='DOMTimer'),busy:tasks};
  const rows=gaps(name).map(g=>{
    const arrival=trace(g.endAt), from=arrival-g.ms*1000;
    const fragments=packets.get(g.pts).parts.filter(h=>h.before===g.bytes);
    assert.equal(fragments.length,1);
    const header=fragments[0].ts;
    assert.ok(header>from && Math.abs(header-arrival)<1000);
    const near=watchers.filter(([t])=>t>=Math.max(from,header-500)&&t<=header);
    const net=readers.filter(([t,d])=>t<=header&&header<t+d);
    const handlers=io.filter(([t,d])=>t<=header&&header<t+d);
    const q=near.length===1 && byTime.get(near[0][0]);
    if (!q || net.length!==1 || handlers.length!==1) return {...g,unmatched:[near.length,!!q,net.length,handlers.length]};
    const [w,d]=near[0], [n,nd]=net[0], [i]=handlers[0];
    assert.ok(w<=n && i<=n);
    const a=Math.max(from,q.posted), b=q.begin;
    const costs=Object.fromEntries(Object.entries(labels).map(([k,v])=>[k,union(v,a,b)/1000]));
    const blocking=tasks.filter(([t,d])=>t<b&&t+d>a&&d>500).map(([t,d,,cpu,f,file])=>({t,d,cpu,f,file}));
    const calls=main.filter(([t,d,k])=>t<b&&t+d>a&&d>500&&k==='v8.callFunction').map(x=>[x[5],x[1]]);
    const prev=majors.findLast(([t,d])=>t+d<=q.posted);
    const sinceMajor=prev && (q.posted-prev[0]-prev[1])/1000;
    return {...g,header,w,posted:q.posted,sinceMajor,queue:q.queue,within:(b-a)/1000,renderer:d/1000,
      rendererToIO:(i-w)/1000,ioToReader:(n-i)/1000,reader:nd/1000,readerToHeader:(header-n)/1000,
      rendererToHeader:(header-w)/1000,headerToHost:(arrival-header)/1000,...costs,blocking,calls};
  });
  const matched=rows.filter(x=>!x.unmatched);
  const duration=events=>stats(events.map(x=>x[1]/1000));
  const value=events=>events.filter(inside).map(x=>x[5].value);
  const mc=majors.filter(inside), dump=dumps.filter(inside), sw=sweep.filter(inside);
  const marking=value(named('V8.GCIncrementalMarkingStart'));
  const periods=cadence(mc.map(x=>x[0]/1000-origin),p.transport);
  const nvp=value(named('V8.GCTraceGCNVP')).map(v=>JSON.parse(v)).filter(x=>x.gc==='mc');
  assert.equal(nvp.length,mc.length);
  const gcWork=[...majors,...sweep].sort(order);
  const down=downlink(e,transport,trace,tasks);
  const writes=new Map(p.serverSends.map(row=>[row[0],row[1]]));
  const clean=transport.filter(t=>!union(gcWork,trace(t.capturedAt),trace(t.at)));
  const tail=transport.toSorted((a,b)=>b.backendToPageMs-a.backendToPageMs).slice(0,5).map(t=>{
    const a=trace(t.hostSendAt),b=trace(t.at);
    return {...down.find(x=>x.pts===t.pts),down:round(t.backendToPageMs),nativeQueue:round(t.backendQueueMs),
      write:round(writes.get(t.packetId)),main:round(union(tasks,a,b)/1000),gc:round(union(gcWork,a,b)/1000),
      mib:round((t.payloadBytes-24)/2**20)};
  });
  const sections=[5500,8500,11500].map(pts=>{
    const within=x=>x>=pts&&x<pts+3000;
    const groups=transport.filter(t=>within(t.pts));
    return {pts,groups:groups.length,pairs:groups.filter(t=>t.count===2).length,
      rtt:stats(groups.map(t=>t.rttMs)),down:stats(groups.map(t=>t.backendToPageMs)),
      chunk:stats(decodes.filter(d=>within(d.anchor)).map(d=>d.chunkMs))};
  });
  const summary={name,offset:offsets[0],groups:transport.length,chunks:decodes.length,
    moved:decodes.filter(d=>d.detached).length,chunk:stats(decodes.map(d=>d.chunkMs)),
    chunkTotal:round(sum(decodes.map(d=>d.chunkMs))),mib:round(sum(transport.map(t=>t.payloadBytes-24))/2**20),
    watchers:watchers.filter(inside).length,tracked:normal.length,allQueue:stats(normal),
    count:rows.length,matched:matched.length,
    timing:Object.fromEntries(['other','queue','within','busy','renderer','rendererToIO','ioToReader','reader','readerToHeader','rendererToHeader','headerToHost']
      .map(k=>[k,stats(matched.map(x=>x[k]))])),
    totals:Object.fromEntries(['ms','other','queue','within',...Object.keys(labels)].map(k=>[k,round(sum(matched.map(x=>x[k])))])),
    dominant:Object.fromEntries(Object.keys(labels).map(k=>[k,matched.filter(x=>x[k]>x.ms/2).length])),
    minusStats:matched.filter(x=>x.other-x.stats>=6).length,
    gc:{major:mc.length,wall:duration(mc),cpu:stats(mc.map(x=>x[3]/1000)),dump:duration(dump),
      total:sum(mc.map(x=>x[1]))/1000,dumpTotal:union(dumps,start,end)/1000,
      remainder:stats(mc.map(([t,d])=>(d-union(dumps,t,t+d))/1000)),
      triggers:marking.map(x=>x.reason),minOldMiB:round(Math.min(...marking.map(x=>x.old_gen_space_available/2**20))),
      triggerTasks:named('V8.GCIncrementalMarkingStart').filter(inside).map(([t])=>
        tasks.find(([s,d])=>s<=t && s+d>t)?.[4]),
      globalMiB:stats(marking.map(x=>x.global_consumed_bytes/2**20)),
      externalGrowthMiB:stats(value(named('V8.GCEnsureMinimumRemainingAllocationLimit')).map(x=>x.external_memory_since_mark_compact/2**20)),
      postExternalMiB:stats(value(named('V8.GCUpdateAllocationLimits')).filter(x=>x.caller==='RecomputeLimitsAfterMajorGC').map(x=>x.external_memory_low_since_last_gc/2**20)),
      safe:stats(nvp.map(x=>x.time_to_safepoint)),sweepArray:stats(nvp.map(x=>x['finish.sweep_array_buffers'])),
      interval:stats(periods.map(x=>x.time)),mib:stats(periods.map(x=>x.mib)),minor:duration(minor.filter(inside)),
      sweep:duration(sw),sweepTotal:sum(sw.map(x=>x[1]))/1000,
      slowSweep:sw.filter(x=>x[1]>500).length,slowCpu:stats(sw.filter(x=>x[1]>500).map(x=>x[3]/1000))},
    hostWrite:stats(transport.map(t=>writes.get(t.packetId))),
    downParts:Object.fromEntries(['first','span','deliver','page'].map(k=>[k,stats(down.map(x=>x[k]))])),
    clean:{count:clean.length,rtt:stats(clean.map(t=>t.rttMs)),down:stats(clean.map(t=>t.backendToPageMs))},sections,tail};
  writeFileSync(base+name+'/pauses.json',JSON.stringify({summary,rows,clean:clean.map(t=>({pts:t.pts,count:t.count,rtt:t.rttMs,down:t.backendToPageMs}))},null,2));
  console.log(JSON.stringify(summary));
  for (const x of rows.filter(x=>x.unmatched)) console.log(x.pts,x.unmatched);
}
if (import.meta.main) {
  console.log(JSON.stringify(history()));
  for (const name of process.argv.slice(2)) analyze(name);
}
