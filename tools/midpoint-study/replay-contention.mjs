import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { protectTail, selectiveYield } from './contention-rules.mjs';

const round = n => +n.toFixed(3);
const sum = (a,k) => round(a.reduce((v,x)=>v+x[k],0));
const stats = values => {
  const a = values.toSorted((x,y)=>x-y);
  assert.ok(a.every(Number.isFinite));
  return a.length ? [.5,.95,.99,1].map(q=>round(a[Math.ceil(q*a.length)-1])) : [];
};
function socket(rows) {
  const gaps = rows.flatMap(x=>x.gaps);
  const band = a => ({n:a.length,ms:sum(a,'ms'),own:sum(a,'own'),pack:sum(a,'pack'),send:sum(a,'send'),
    other:sum(a,'other'),after:sum(a,'post')});
  const unexplained = gaps.filter(x=>x.other>=6);
  return {
    n:rows.length,early:rows.filter(x=>x.firstWait<0).length,stalls:sum(rows,'stalls'),
    times:Object.fromEntries(['up','firstWait','predecessor','rearm','header','span','pauses','rest','ack','rtt']
      .map(k=>[k,stats(rows.map(x=>x[k]))])),
    totals:Object.fromEntries(['up','predecessor','rearm','header','span','pauses','rest','headerNext'].map(k=>[k,sum(rows,k)])),
    maxClockError:rows.length ? round(Math.max(...rows.map(x=>Math.abs(x.clockError)))) : null,
    all:band(gaps),initial:band(gaps.filter(x=>x.bytes<=128*1024)),
    middle:band(gaps.filter(x=>x.bytes>128*1024 && x.bytes<10*1024*1024)),
    late:band(gaps.filter(x=>x.bytes>=10*1024*1024)),
    unexplained:unexplained.length,quiet:unexplained.filter(x=>x.quiet).length,
    residual:stats(unexplained.map(x=>x.other)),
    cadence:stats(unexplained.slice(1).map((x,i)=>x.endAt-unexplained[i].endAt))
  };
}

function backlog(rows) {
  const late=rows.filter(({u})=>u.firstWait>=5);
  const high=rows.filter(({u})=>u.packBytes>=4*1024*1024);
  return {
    late:late.length,behind:late.filter(({u})=>u.predecessor>0).length,
    intersect:late.filter(({u})=>u.interference>0).length,
    capped:late.filter(({u})=>u.wait>=16).length,
    tailGuard:late.filter(({u})=>protectTail(u.packBytes,u.wait) && u.age<=90).length,
    high:high.length,lateHigh:high.filter(({u})=>u.firstWait>=5).length,
    highAtCap:high.filter(({u})=>u.wait>=16).length,
    enough:high.filter(({u})=>u.packedWhilePending-u.interference<=4).length,
    moreCallbacks:high.filter(({packing})=>packing.nextCallback<=4).length
  };
}

// Local counterfactual only. Keep unrelated service fixed. Do not claim
// network progress proportional to bufferedAmount or a change in real RTT.
function tail(rows) {
  const applied=[];
  const optimistic=rows.map(({u})=>u.rtt);
  for (const [i,{u,packing}] of rows.entries()) {
    const budget = protectTail(u.packBytes,u.wait);
    if (!budget || u.age>90) continue;
    // Optimistic case: delete the preceding packet's entire overlapping
    // pause if its remaining work fits; otherwise credit no improvement.
    const residual = Math.max(0,u.packedWhilePending-u.interference);
    const clear = residual<=budget && u.interference>0;
    const saved = clear ? Math.min(u.interference,u.packedWhilePending) : 0;
    const delay = clear ? Math.min(budget,Math.max(1,Math.ceil(residual))) : budget;
    // First byte is gated by both send start and the host read being armed.
    // Moving it before the end of send could extend the initial pause again.
    const delta = (d,gain) => Math.max(d,u.armLead-gain)-Math.max(0,u.armLead);
    // Screen the RTT tail even under full translation of host time savings
    // to page callbacks. Count each frame once, including adjacent triggers.
    if (i) optimistic[i-1]-=saved;
    optimistic[i]+=delta(delay,saved);
    applied.push({budget,clear,saved,delay,firstDelta:delta(delay,saved),noGain:delta(budget,0),
      prev:packing.priorRtt,now:u.rtt,risk:packing.nextCallback<=delay,collision:packing.nextPack<delay,
      nearExpiry:u.age+delay>90});
  }
  return {triggers:applied.length,clear:applied.filter(x=>x.clear).length,saved:sum(applied,'saved'),
    delay:sum(applied,'delay'),firstDelta:sum(applied,'firstDelta'),noGain:sum(applied,'noGain'),
    risk:applied.filter(x=>x.risk).length,collision:applied.filter(x=>x.collision).length,
    nearExpiry:applied.filter(x=>x.nearExpiry).length,
    previous:stats(applied.map(x=>x.prev)),current:stats(applied.map(x=>x.now)),
    rtt:stats(rows.map(x=>x.u.rtt)),optimistic:stats(optimistic)};
}
function gpu(rows,policy) {
  const decisions = rows.map(({state,label})=>{
    const cap=policy(state);
    const delay=cap ? Math.min(cap,label.ready+1) : 0;
    const cost=delay ? Math.max(0,delay-Math.max(0,label.queue)) : 0;
    const boundary=cost>0 && label.blocking;
    return {delay,cost,boundary,hit:boundary ? label.missedKey : null,risk:delay>label.next,
      toCopy:label.toCopy};
  });
  const chosen=decisions.filter(x=>x.delay>0), hits=chosen.filter(x=>x.hit!==null);
  return {trigger:chosen.length,boundaries:chosen.filter(x=>x.boundary).length,
    hit:hits.length,unique:new Set(hits.map(x=>x.hit)).size,falsePositive:chosen.length-hits.length,
    risk:chosen.filter(x=>x.risk).length,delay:sum(chosen,'delay'),cost:sum(chosen,'cost'),
    before:stats(decisions.map(x=>x.toCopy)),after:stats(decisions.map(x=>x.toCopy+x.cost))};
}
const names = process.argv.slice(2);
assert.ok(names.length && new Set(names).size===names.length);
const dir = 'build/midpoint/';
let context;
const batches=[];
for (const name of names) {
  const {meta,rows} = JSON.parse(readFileSync(dir+name+'/contention.json','utf8'));
  assert.equal(name,meta.name);
  context ??= [meta.chrome,meta.sample];
  assert.deepEqual(context,[meta.chrome,meta.sample]);
  const u=rows.map(x=>x.u);
  const report={meta,full:socket(u),slow:socket(u.filter(x=>x.up>25)),
    peak:socket(u.filter(x=>x.pts>=11300 && x.pts<11800)),backlog:backlog(rows),tail:tail(rows),
    all:gpu(rows,s=>s.pending ? Infinity : 0),
    drift:gpu(rows,s=>s.pending && s.drift>=16 ? 8 : 0),
    decoding:gpu(rows,s=>s.pending && s.decoding>0 ? 8 : 0),
    broad:gpu(rows,s=>s.pending && s.sinceComplete>=16 && s.lastCopy<=17 ? 8 : 0),
    selective:gpu(rows,selectiveYield)};
  writeFileSync(dir+name+'/contention-ab.json',JSON.stringify(report,null,2));
  batches.push({report,rows});
}
function summarize(runs) {
  const rows=runs.flatMap(r=>r.rows), u=rows.map(x=>x.u);
  const totals = (section,keys) => Object.fromEntries(keys.map(k=>[k,sum(runs.map(r=>r.report[section]),k)]));
  const full=socket(u),slow=socket(u.filter(x=>x.up>25));
  // Never difference timestamps across independent clock origins.
  delete full.cadence;
  delete slow.cadence;
  return {runs:runs.map(r=>r.report.meta.name),full,slow,backlog:backlog(rows),
    tail:totals('tail',['triggers','clear','saved','delay','firstDelta','noGain','risk','collision','nearExpiry']),
    targets:sum(runs.map(r=>r.report.meta),'targets'),
    ...Object.fromEntries(['all','drift','decoding','broad','selective'].map(k=>[k,
      totals(k,['trigger','boundaries','hit','unique','falsePositive','risk','delay','cost'])]))};
}
const summary={combined:summarize(batches)};
for (const side of new Set(batches.map(r=>r.report.meta.side))) {
  summary[side]=summarize(batches.filter(r=>r.report.meta.side===side));
}
console.log(JSON.stringify(summary,null,2));
