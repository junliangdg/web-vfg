import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const names=process.argv.slice(2);
const root='build/midpoint/';
const round=n=>+n.toFixed(3);
const sum=values=>values.reduce((n,x)=>n+x,0);
function stats(values) {
  assert.ok(values.length && values.every(Number.isFinite));
  const sorted=values.toSorted((a,b)=>a-b);
  return [.5,.95,.99].map(q=>round(sorted[Math.ceil(sorted.length*q)-1]));
}
function collect(name) {
  const read=file=>JSON.parse(readFileSync(root+name+'/'+file+'.json','utf8'));
  const r=read('run'),p=r.finish.report.profile,d=read('display').results;
  assert.ok(r.strictCsp && r.readbackSlots===2 && r.testUpload==='registered' && r.sourceFps===60);
  assert.equal(r.finish.report.counters.resets,r.start.report.counters.resets);
  assert.equal(d.direct,d.groups);
  assert.equal(d.sinceStartUnmatched,0);
  assert.equal(d.creditDrops,0);
  const window=pts=>pts>=5500 && pts<14500;
  const inputs=p.transport.filter(t=>window(t.pts));
  const decodes=p.decodes.filter(x=>window(x.anchor));
  assert.deepEqual(decodes.map(x=>x.anchor),inputs.filter(x=>x.count===2).map(x=>x.pts));
  assert.ok(decodes.every(x=>x.detached===(r.side==='V')));
  const gaps=read('contention').rows.flatMap(x=>x.u.gaps.filter(g=>g.other>=6));
  const writes=new Map(p.serverSends.map(s=>[s[0],s]));
  const prev=new Map(p.transport.map(x=>[x.packetId+1,x]));
  const pairs=inputs.filter(x=>x.count===2).map(t=>{
    const last=prev.get(t.packetId),send=writes.get(t.packetId);
    assert.ok(last && last.generation===t.generation && last.epoch===t.epoch);
    // Force-IDR request from frames.cpp. The other group may contain periodic
    // keyframes. Restrict the content comparison to identical input endpoints.
    return {stamp:[Math.round(last.pts*1000),Math.round(t.pts*1000)].join('/'),
      force:last.count===1,mib:(t.payloadBytes-24)/2**20,write:send[1],down:t.backendToPageMs,
      encode:t.encodeMs[0],rwin:send[10].socketTiming?.rwinMs};
  });
  const slow=pairs.filter(x=>x.write>=10);
  const summary={name,side:r.side,groups:d.groups,pairs:d.pairs,detached:decodes.filter(x=>x.detached).length,
    chunk:stats(decodes.map(x=>x.chunkMs)),chunkTotal:round(sum(decodes.map(x=>x.chunkMs))),
    pauses:gaps.length,residual:round(sum(gaps.map(x=>x.other))),slow:slow.length,slowForced:slow.filter(x=>x.force).length,
    ack:d.ackFromSend,queue:d.queue,copy:d.copy,down:d.downlink,rtt:d.rtt,matched:d.matchedDisplays,
    events:d.displayEvents,fps:d.displayEventFps,interval:d.intervalP99,latency:d.latency,missed:d.missedGroups,
    writes:d.writes,burst:d.writeBurst};
  return {summary,pairs,environment:[r.version.product,r.sample,r.sourceFps,...r.start.size]};
}
const runs=names.map(collect);
const order=runs.map(x=>x.summary.side).join('');
assert.ok(['JVVJ','VJJV'].includes(order));
for (const run of runs) assert.deepEqual(run.environment,runs[0].environment);
// Give each stamp one vote even when multiple passes have the same flag.
const byStamp=Object.values(Object.groupBy(runs.flatMap(r=>r.pairs),x=>x.stamp));
const comparable=byStamp.filter(group=>group.some(x=>x.force)&&group.some(x=>!x.force));
const fields=['mib','encode','write','down'];
if (order==='JVVJ') fields.push('rwin');
function compare(groups) {
  return Object.fromEntries(fields.map(k=>{
    const values=groups.map(g=>[false,true].map(force=>{
      const xs=g.filter(x=>x.force===force);
      return sum(xs.map(x=>x[k]))/xs.length;
    }));
    return [k,{count:values.length,other:stats(values.map(x=>x[0])),force:stats(values.map(x=>x[1])),
      delta:stats(values.map(([x,y])=>y-x)),higher:values.filter(([x,y])=>y>x).length}];
  }));
}
const summary={order,runs:runs.map(r=>r.summary),matched:compare(comparable)};
writeFileSync(root+names[0]+'/transfer-summary.json',JSON.stringify(summary,null,2));
console.log(JSON.stringify(summary));
