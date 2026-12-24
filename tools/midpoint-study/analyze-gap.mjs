import assert from 'node:assert/strict';
import {createReadStream,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {downlink,union} from './analyze-pauses.mjs';
const root='build/midpoint/', mib=1024**2;
const sum=a=>a.reduce((s,v)=>s+v,0);
const round=n=>+n.toFixed(3);
function stats(a) {
  assert.ok(a.every(Number.isFinite));
  a.sort((x,y)=>x-y);
  return a.length ? [.5,.95,.99,1].map(q=>round(a[Math.ceil(q*a.length)-1])) : [];
}
async function network(dir,r,transport) {
  const e={replies:[],reads:[],receives:[]}, tasks=[], marks=[], networkThreads=new Set();
  const lines=createInterface({input:createReadStream(dir+'mse-trace.json'),crlfDelay:Infinity});
  for await (const line of lines) {
    if (!line.startsWith('{"args":') || !/webvfg-display-clock|WEBSOCKET_RECV_FRAME_HEADER|SOCKET_BYTES_RECEIVED|WebSocketReceive|ThreadControllerImpl::RunTask/.test(line)) continue;
    const x=JSON.parse(line.split('],"metadata":')[0].replace(/,$/,''));
    const p=x.args.params;
    if (x.name==='webvfg-display-clock') marks.push(x);
    if (x.name==='WEBSOCKET_RECV_FRAME_HEADER') e.replies.push([x.ts,p.payload_length,p.source_start_time,p.opcode,p.final]);
    if (x.name==='WEBSOCKET_RECV_FRAME_HEADER' && p.opcode===2) networkThreads.add(x.pid+'/'+x.tid);
    if (x.name==='SOCKET_BYTES_RECEIVED') e.reads.push([x.ts,p.byte_count,p.source_start_time]);
    if (x.name==='WebSocketReceive') e.receives.push([x.ts,x.args.data.dataLength,x.args.data.identifier]);
    if (x.name==='ThreadControllerImpl::RunTask' && x.dur) tasks.push([x.ts,x.dur,x.pid,x.tid]);
  }
  assert.equal(marks.length,1);
  const [mark]=marks,trace=ms=>mark.ts+(ms-r.anchor)*1000;
  const main=tasks.filter(x=>x[2]===mark.pid&&x[3]===mark.tid).sort((a,b)=>a[0]-b[0]);
  assert.ok(main.length);
  // Exclude keepalive frames during the post-window trace drain.
  e.replies=e.replies.filter(x=>x[0]<=trace(transport.at(-1).at)+110);
  assert.equal(networkThreads.size,1);
  const io=tasks.filter(x=>networkThreads.has(x[2]+'/'+x[3])).sort((a,b)=>a[0]-b[0]);
  assert.ok(io.length);
  const upload=r.finish.report.profile.capture.filter(x=>x.packMs>=0&&x.portSendMs>=0)
    .map(x=>[trace(x.sentAt-x.portSendMs-x.packMs),(x.portSendMs+x.packMs)*1000]).sort((a,b)=>a[0]-b[0]);
  return downlink(e,transport,trace,main,(a,d,last,rx)=>({
    ioBusy:d?union(io,a,a+d)/1000:0,packSend:d?union(upload,a,a+d)/1000:0,
    deliveryBusy:union(main,last,rx)/1000,deliveryUpload:union(upload,last,rx)/1000
  }));
}
function summary(rows) {
  const large=rows.filter(x=>x.mb>=3),slow=rows.filter(x=>x.write>=10);
  const keys=['mb','encode','queue','write','rwin','post','down','rtt','first','span','longest','busy','deliver','page'];
  const count=k=>rows[0]?.[k]==null?undefined:rows.filter(x=>x[k]).length;
  return {n:rows.length,key:count('key'),keep:count('keep'),transferred:count('transfer'),large:large.length,slow:slow.length,
    windowSlow:rows[0]?.rwin==null?undefined:slow.filter(x=>x.rwin>=x.write-2).length,late:rows.filter(x=>x.post>=5).length,
    totals:Object.fromEntries(['mb','encode','chunk','rwin','cwnd','retransmit','write'].filter(k=>rows[0]?.[k]!=null).map(k=>[k,round(sum(rows.map(x=>x[k])))])),
    ...Object.fromEntries(keys.filter(k=>rows[0]?.[k]!=null).map(k=>[k,stats(rows.map(x=>x[k]))]))};
}
const runs=[];
for(const name of process.argv.slice(2)) {
  const dir=root+name+'/', read=f=>JSON.parse(readFileSync(dir+f+'.json','utf8'));
  const r=read('run'), p=r.finish.report.profile, net=existsSync(dir+'cold.txt');
  const tcp=Number.isFinite(p.serverSends.find(x=>x[10]?.directInput)?.[10].socketTiming?.rwinMs);
  if (net) assert.ok(tcp);
  assert.ok(r.strictCsp&&r.sourceFps===60&&r.readbackSlots===2&&r.testUpload==='registered');
  assert.ok(existsSync(dir+'restored.txt') && r.start.pts<5.5 && r.finish.pts>=14.5);
  assert.equal(r.finish.report.settings.gapReferenceV1,'RW'.includes(r.side));
  const ts=p.transport.filter(t=>t.pts>=5500&&t.pts<14500);
  const parts=net?await network(dir,r,ts):[];
  const rows=ts.map((t,i)=>{
    const c=p.capture.find(x=>x.sourceId===t.sourceId),d=p.decodes.find(x=>x.anchor===t.pts);
    const w=p.serverSends.find(x=>x[0]===t.packetId),s=w[10].socketTiming;
    const prev=p.transport.find(x=>x.packetId===t.packetId-1),pair=t.count===2;
    assert.ok(c.acceptedAt && w[10].directInput);
    assert.equal(Number.isFinite(s?.rwinMs),tcp);
    assert.equal(pair,!!d); assert.equal(pair,t.payloadBytes>24);
    if (i) assert.equal(prev,ts[i-1]);
    if (!net) {
      assert.equal(c.reset,!pair);
      if(c.keepReference) assert.ok(pair && prev.count===1 && 'RW'.includes(r.side));
      if(pair && prev.count===1 && !c.keepReference) assert.ok(d.key);
      if(pair) assert.equal(d.detached,'VW'.includes(r.side));
    }
    return {pts:t.pts,prev:prev.pts,pair,...(!net&&{key:!!d?.key,keep:!!c.keepReference,transfer:!!d?.detached,chunk:d?.chunkMs??0}),
      mb:(t.payloadBytes-24)/mib,encode:t.encodeMs[0]??0,queue:t.backendQueueMs,
      write:w[1],rwin:s?.rwinMs,cwnd:s?.cwndMs,retransmit:s?.retransmitted,post:t.at-t.hostSendAt-w[1],
      down:t.backendToPageMs,rtt:t.rttMs,...parts[i]};
  });
  const groups={all:rows,pairs:rows.filter(x=>x.pair),kept:rows.filter(x=>x.keep),large:rows.filter(x=>x.mb>=3),slow:rows.filter(x=>x.write>=10),late:rows.filter(x=>x.post>=5)};
  const result=Object.fromEntries(Object.entries(groups).map(([k,v])=>[k,summary(v)]));
  if (!net) {
    result.display=read('display').results;
    assert.equal(result.display.sinceStartUnmatched,0);
    assert.equal(result.display.groups,rows.length);
    result.pauses=read('contention').rows.flatMap(x=>x.u.gaps.filter(g=>g.other>=6)).length;
    runs.push({name,rows,side:r.side,tcp});
  } else {
    const stalls=rows.filter(t=>t.longest>=5),delayed=rows.filter(t=>t.deliver>=3);
    result.overlap={stalls:stalls.length,duringUpload:stalls.filter(t=>t.packSend>=3).length,
      delayed:delayed.length,afterReadDuringUpload:delayed.filter(t=>t.deliveryUpload>=3).length};
  }
  writeFileSync(dir+'gap.json',JSON.stringify({...result,rows},null,2));
  console.log(name,JSON.stringify(result.all));
}
if (runs.length===8 || runs.length===4) {
  assert.equal(runs.map(x=>x.side).join(''),runs.length===4?'RJJR':'JRWVVWRJ');
  assert.ok(runs.every(x=>x.tcp===(runs.length===8)));
  const comparisons=[];
  for(const [a,b] of runs.length===4?[[1,0],[2,3]]:[[0,1],[7,6],[0,2],[7,5],[3,2],[4,5]]) {
    const control=runs[a],test=runs[b];
    const same=test.rows.filter(t=>t.keep).map(t=>[control.rows.find(c=>c.key&&c.pts===t.pts&&c.prev===t.prev),t]).filter(x=>x[0]);
    comparisons.push({a:control.name,b:test.name,left:summary(same.map(x=>x[0])),right:summary(same.map(x=>x[1]))});
  }
  writeFileSync(root+runs[0].name+'/matched-gap.json',JSON.stringify(comparisons,null,2));
}
