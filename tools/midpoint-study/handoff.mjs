import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const round = x => +x.toFixed(3);
const sum = (rows,key) => round(rows.reduce((v,x)=>v+x[key],0));
const stats = a => a.length ? [.5,.95,.99,1].map(q=>round(a.toSorted((x,y)=>x-y)[Math.ceil(q*a.length)-1])) : [];
const stamp = pts => Math.round(pts*1000);
function analyze(name) {
  const dir = 'build/midpoint/' + name + '/';
  const read = file => JSON.parse(readFileSync(dir + file + '.json', 'utf8'));
  const r = read('run'), p = r.finish.report.profile;
  const events = read('mse-trace').traceEvents, mark = events.find(e=>e.name==='webvfg-display-clock');
  const at = e => (e.ts-mark.ts)/1000+r.anchor;
  const gpu = events.filter(e=>e.pid===r.gpuPid);
  const outs = gpu.filter(e=>e.name==='MojoVideoDecoderService::OnDecoderOutput' && e.ph==='X' &&
    e.args.video_frame?.includes('range:LIMITED') && e.args.video_frame.includes('natural_size:3840x2160 '))
    .map(at).sort((a,b)=>a-b);
  const tasks = new Map(events.filter(e=>e.pid===mark.pid && e.name==='SyncReadbackThread::Readback')
    .map(e=>[e.args.timestamp,{ start:at(e), end:at(e)+e.dur/1000 }]));
  const replies = new Map(p.transport.map(t=>[t.sourceId,t]));
  const sockets = new Map(p.serverSends.map(s=>[s[0],s[9]]));
  const rows = [];
  for (const [i,c] of p.capture.entries()) {
    if (c.pts<5500 || c.pts>=14500) continue;
    const [prev,,next,third] = p.capture.slice(i-1,i+3);
    const t = replies.get(c.sourceId), before = replies.get(prev.sourceId);
    const socket = sockets.get(before.packetId);
    assert.ok(socket?.gaps && c.packBytes>=0 && before.packetId+1===t.packetId && c.acceptedAt);
    const sendStart = c.sentAt-c.portSendMs, begin = c.packStartedAt ?? sendStart-c.packMs, mid = begin+c.packMs;
    const overlaps = (from,to) => socket.gaps.reduce((v,[end,ms])=>{
      const finish = before.hostReceivedAt-socket.readSpanMs+end;
      return v+Math.max(0,Math.min(to,finish)-Math.max(from,finish-ms));
    },0);
    const packing = overlaps(begin,mid), sending = overlaps(sendStart,c.sentAt);
    const prior = Math.max(0,before.hostReceivedAt-begin);
    const remaining = Math.max(0,prior-packing-sending);
    const soft = c.packBytes>=131072 && c.packBytes<2097152;
    const wait = c.uplinkPackWaitMs ?? 0;
    const active = next.copyStartedAt<begin && next.copiedAt>begin;
    const done = next.copiedAt<begin;
    const task = tasks.get(stamp(next.pts));
    const current = tasks.get(stamp(c.pts));
    const following = tasks.get(stamp(third.pts));
    assert.ok(task && current && following);
    if (c.advanced) assert.ok(third.copyStartedAt>=mid-.2 && third.copyStartedAt<=c.sentAt);
    const early = done && third.at<=begin && third.copyStartedAt>=c.sentAt-.01 &&
      third.copyStartedAt-c.sentAt<.5 && third.captureWaitMs>0;
    const idle = Math.max(0,following.start-task.end);
    const room = early ? Math.min(c.portSendMs,idle) : 0;
    const source = outs.filter(x=>x>=following.start-room && x<following.start).length;
    // Optimistic fixed-service estimate. Eliminate only the overlap with
    // this packet, keep the remaining part of the previous transfer.
    const budget = Math.min(3,16-wait);
    const protect = soft && active && wait>=8 && budget>0;
    const shift = protect ? Math.min(budget,Math.max(0,next.copiedAt-begin),remaining) : 0;
    const lateSource = p.source.some(x=>x.at+x.dispatchMs>c.sentAt && x.at+x.dispatchMs<=c.sentAt+shift);
    const later = outs.find(x=>x>=task.start);
    assert.ok(Number.isFinite(later));
    const queue = Math.max(0,task.start-next.copyStartedAt);
    rows.push({pts:c.pts,bytes:c.packBytes,soft,active,protect,shift,prior,remaining,
      packing,sending,unblocked:protect && shift>=remaining,lateSource,
      early,room,source,queue,idle,serial:task.start-current.end<.5,
      nextOutput:later-task.start,thread:task.end-task.start,
      toHost:t.hostReceivedAt-c.at,toRead:c.copiedAt-c.at,readyWait:begin-c.copiedAt,
      advanced:!!c.advanced,advance:c.advanced ? c.sentAt-third.copyStartedAt : 0,
      overlapRead:c.advanced ? Math.max(0,Math.min(c.sentAt,following.end)-Math.max(sendStart,following.start)) : 0,
      guard:c.guardMs??0});
  }
  function group(list) {
    return {n:list.length,packing:sum(list,'packing'),sending:sum(list,'sending'),
      prior:stats(list.map(x=>x.prior)),remaining:stats(list.map(x=>x.remaining)),
      thread:stats(list.map(x=>x.thread)),nextOutput:stats(list.map(x=>x.nextOutput)),
      toHost:stats(list.map(x=>x.toHost)),toRead:stats(list.map(x=>x.toRead)),readyWait:stats(list.map(x=>x.readyWait))};
  }
  const soft = rows.filter(x=>x.soft), active = rows.filter(x=>x.protect), early = rows.filter(x=>x.early);
  const advanced = rows.filter(x=>x.advanced);
  const summary = {name,all:group(rows),soft:group(soft),active:group(active),
    clear:active.filter(x=>x.unblocked).length,shift:sum(active,'shift'),late:active.filter(x=>x.lateSource).length,
    early:early.length,room:sum(early,'room'),source:sum(early,'source'),
    serial:group(rows.filter(x=>x.serial)),idle:group(rows.filter(x=>!x.serial)),
    guard:rows.filter(x=>x.guard>0).length,advanced:advanced.length,
    overlapRead:stats(advanced.map(x=>x.overlapRead)),started:advanced.filter(x=>x.overlapRead>0).length};
  writeFileSync(dir+'handoff.json',JSON.stringify({summary,rows},null,2));
  console.log(JSON.stringify(summary));
}
for (const name of process.argv.slice(2)) analyze(name);
