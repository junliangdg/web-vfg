import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

// Inputs are the detailed 4K60 socket traces plus pressure.mjs / replay-yield.mjs.
// Keep submit-time state separate from the future labels used for scoring.
const key = pts => Math.round(pts*1000);
const overlap = (a,b,x,y) => Math.max(0,Math.min(b,y)-Math.max(a,x));
const total = (rows,k) => rows.reduce((n,x)=>n+x[k],0);
const close = (a,b,tol=.01) => assert.ok(Math.abs(a-b)<tol, a+' vs '+b);
function analyze(name) {
  const dir = 'build/midpoint/'+name+'/';
  const load = file => JSON.parse(readFileSync(dir+file+'.json','utf8'));
  const r = load('run'), p = r.finish.report.profile, {groups,full} = load('pressure');
  assert.equal(full.matched,groups.length);
  assert.equal(r.readbackSlots,2);
  assert.equal(r.sourceFps,60);
  const target = load('yield');
  const boundaries = new Map(target.rows.map(x=>[key(x.pts),x]));
  const missed = target.intervals.filter(x=>!x.selected);
  assert.equal(missed.length,full.skipped.delayed);
  const replies = new Map(p.transport.map(x=>[x.sourceId,x]));
  const sockets = new Map(p.serverSends.map(x=>[x[0],x[9]]));
  const sync = p.capture.map(c=>{
    const start = c.sentAt-c.portSendMs, pack = c.packStartedAt ?? start-c.packMs;
    return {pack,packed:Math.min(pack+c.packMs,start),start,end:c.sentAt};
  });
  const rows = [];
  const dispatch = p.source.map(x=>x.at+x.dispatchMs);
  const activity = [...dispatch,...p.capture.flatMap(x=>[x.copyStartedAt,x.copiedAt,x.sentAt,x.acceptedAt]),
    ...p.transport.map(x=>x.at),...p.writes.map(x=>x.at),...p.decodes.map(x=>x.ready)].filter(Number.isFinite);
  for (const [i,c] of p.capture.entries()) {
    if (c.pts<5500 || c.pts>=14500) continue;
    const prior = p.capture[i-1], reply = replies.get(c.sourceId), t = sync[i];
    const socket = sockets.get(reply.packetId), received = reply.hostReceivedAt;
    assert.ok(socket.previousRead.length===3 && socket.gaps.length<32 && c.acceptedAt && reply.pts===c.pts);
    const arm = received-socket.armedBeforeLastMs, first = received-socket.readSpanMs;
    const prevEnd = arm+socket.previousRead[2];
    assert.ok(prevEnd<=arm && arm<=first && first<=received);
    const spans = (a,b) => {
      let own=0,pack=0,send=0;
      for (let j=i;j<sync.length && sync[j].pack<b;j++) {
        const u = sync[j];
        if (j===i) own = overlap(a,b,u.start,u.end);
        else {
          pack += overlap(a,b,u.pack,u.packed);
          send += overlap(a,b,u.start,u.end);
        }
      }
      return {own,pack,send,other:Math.max(0,b-a-own-pack-send)};
    };
    const gaps = socket.gaps.map(([end,ms,bytes,after])=>{
      assert.ok(end>=ms-.001 && end<=socket.readSpanMs+.001 && bytes>=12 && bytes<after);
      const a=first+end-ms,b=first+end;
      const parts=spans(a,b);
      const quiet=parts.other>=6 && !activity.some(x=>x>a+1 && x<b-1);
      return {bytes,ms,post:overlap(a,b,t.end,received),...parts,quiet,endAt:b};
    });
    // Partition only time after send returns. A header may already be in the slot.
    const predecessor = Math.max(0,prevEnd-t.end);
    const rearm = Math.max(0,arm-Math.max(prevEnd,t.end));
    const header = Math.max(0,first-Math.max(arm,t.end));
    const span = received-Math.max(first,t.end);
    const pauses = total(gaps,'post'), rest = span-pauses;
    assert.ok(rest>=-.01);
    const up = received-t.end;
    close(predecessor+rearm+header+pauses+rest,up);
    const tail = spans(Math.max(arm,t.end),Math.max(arm,t.end,first));
    const firstWait = first-t.end;
    const wait = c.uplinkPackWaitMs ?? 0;
    const packedWhilePending = Math.max(0,prevEnd-t.pack);
    const preceding = sockets.get(reply.packetId-1);
    const interference = preceding.gaps.reduce((sum,[end,ms])=>{
      const finish=prevEnd-preceding.readSpanMs+end;
      return sum+overlap(finish-ms,finish,t.pack,t.packed)+overlap(finish-ms,finish,t.start,t.end);
    },0);
    const u = {pts:c.pts,up,rtt:reply.rttMs,ack:c.acceptedAt-t.end,predecessor,rearm,header,firstWait,
      headerNext:tail.pack+tail.send,span,pauses,rest,gaps,packBytes:c.packBytes,firstBytes:c.firstBytes,
      start:t.pack,sentAt:t.end,wait,packedWhilePending,interference,stalls:socket.readStalls.length,
      armLead:arm-t.start,age:t.pack-c.at,
      own:total(gaps,'own'),pack:total(gaps,'pack'),send:total(gaps,'send'),other:total(gaps,'other'),
      clockError:prevEnd-replies.get(prior.sourceId).hostReceivedAt};
    const now = c.copyStartedAt, boundary=boundaries.get(key(c.pts));
    close(boundary.toCopy,c.copiedAt-c.at);
    // Only source callbacks already dispatched can inform this decision.
    const source = p.source.filter(x=>x.at+x.dispatchMs<=now && x.epoch===c.epoch && x.generation===c.generation);
    const last = source.at(-1);
    const decoded = p.decodes.filter(x=>x.submitted<now);
    const completed = p.capture.slice(0,i).findLast(x=>x.copiedAt<now);
    const state = {
      pending:prior.copiedAt>now,held:now-c.at,lastCopy:completed.copyMs,
      drift:(last.at-last.pts)-Math.min(...source.slice(-60).map(x=>x.at-x.pts)),
      decoding:decoded.filter(x=>x.ready>=now).length,
      sinceComplete:now-completed.copiedAt
    };
    const next = p.source.find(x=>x.at+x.dispatchMs>now);
    const missedKey = missed.some(x=>x.k===boundary.hit) ? boundary.hit : null;
    assert.ok(completed.epoch===c.epoch && completed.generation===c.generation &&
      Number.isFinite(groups[rows.length].readQueue) && Number.isFinite(state.drift));
    const label = {ready:prior.copiedAt-now,queue:groups[rows.length].readQueue,
      next:next.at+next.dispatchMs-now,missedKey,blocking:boundary.defer,toCopy:boundary.toCopy};
    close(c.pts,groups[rows.length].pts);
    const packing = {nextCallback:dispatch.find(at=>at>t.end)-t.end,
      nextPack:sync[i+1].pack-t.end,priorRtt:replies.get(prior.sourceId).rttMs};
    rows.push({u,state,label,packing});
  }
  assert.equal(rows.length,groups.length);
  const meta = {name,side:r.side,sample:r.sample,chrome:r.version.product,targets:missed.length};
  writeFileSync(dir+'contention.json',JSON.stringify({meta,rows},null,2));
  console.log(JSON.stringify({...meta,n:rows.length}));
}
for (const name of process.argv.slice(2)) analyze(name);
