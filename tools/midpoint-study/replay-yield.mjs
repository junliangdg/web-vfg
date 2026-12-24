import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const round = x => +x.toFixed(3);
const stats = values => {
  const a = values.toSorted((x,y)=>x-y);
  return a.length ? [.5,.95,.99,1].map(q=>round(a[Math.ceil(q*a.length)-1])) : [];
};
function analyze(name) {
  const dir = 'build/midpoint/'+name+'/';
  const read = file => JSON.parse(readFileSync(dir+file+'.json','utf8'));
  const r = read('run'), p = r.finish.report.profile;
  const {frames,groups} = read('pressure');
  const events = read('mse-trace').traceEvents;
  const mark = events.find(e=>e.name==='webvfg-display-clock');
  const at = e => (e.ts-mark.ts)/1000+r.anchor;
  const tasks = events.filter(e=>e.pid===mark.pid && e.name==='SyncReadbackThread::Readback')
    .toSorted((a,b)=>a.ts-b.ts);
  const captures = new Map(p.capture.map(c=>[Math.round(c.pts*1000),c]));
  const selected = new Map(frames.map(x=>[x.k,x.selected]));
  const outputs = events.filter(e=>e.pid===r.gpuPid && e.ph==='X' && e.name==='MojoVideoDecoderService::OnDecoderOutput' &&
    e.args.video_frame?.includes('range:LIMITED') && e.args.video_frame.includes('natural_size:3840x2160 '))
    .toSorted((a,b)=>a.ts-b.ts);
  const intervals = [];
  for (const [i,e] of outputs.entries()) {
    const k = Math.round(Number(/timestamp:(\d+)/.exec(e.args.video_frame)[1])*.00006);
    if (!selected.has(k) || at(e)-at(outputs[i-1])<=25) continue;
    intervals.push({k,selected:selected.get(k),from:at(outputs[i-1]),until:at(e),breaks:0});
  }
  const rows = [];
  for (const [i,e] of tasks.entries()) {
    const c = captures.get(e.args.timestamp);
    if (!c || c.pts<5500 || c.pts>=14500) continue;
    const last = tasks[i-1], prev = captures.get(last.args.timestamp);
    assert.ok(prev && last.tid===e.tid && last.ts+last.dur<=e.ts);
    const end = at(last)+last.dur/1000;
    // One boundary at a time. Assume instantaneous dispatch, no propagation
    // to other tasks and no change to the original service time.
    const defer = c.copyStartedAt < end && prev.copiedAt > c.copyStartedAt;
    const start = defer ? prev.copiedAt+1 : c.copyStartedAt;
    const cost = defer ? Math.max(0,start-at(e)) : 0;
    const displaced = defer && p.source.some(s=>s.at+s.dispatchMs>c.copyStartedAt && s.at+s.dispatchMs<start);
    const hit = intervals.find(x=>x.from<end && at(e)<x.until);
    if (cost>0 && hit) hit.breaks++;
    rows.push({pts:c.pts,defer,cost,displaced,toCopy:c.copiedAt-c.at,hit:hit?.k});
  }
  assert.equal(rows.length,groups.length);
  const changes = rows.filter(x=>x.cost>0);
  const missed = intervals.filter(x=>!x.selected);
  const lost = new Set(frames.filter(x=>x.callback && !x.sent).map(x=>x.k));
  const replaced = p.source.filter(x=>Number.isFinite(x.waitingPts) && lost.has(Math.round(x.waitingPts*.06)));
  const advanced = p.capture.filter(c=>c.pts>=5500 && c.pts<14500 && c.advanced);
  const guarded = p.capture.filter(c=>c.pts>=5500 && c.pts<14500 && c.guardMs!==undefined);
  const summary = {name,changed:changes.length,cost:stats(changes.map(x=>x.cost)),
    prior:stats(rows.map(x=>x.toCopy)),trial:stats(rows.map(x=>x.toCopy+x.cost)),
    risk:rows.filter(x=>x.displaced).length,breaks:changes.filter(x=>x.hit!==undefined).length,
    skipped:missed.length,covered:missed.filter(x=>x.breaks).length,
    useful:changes.filter(x=>missed.some(y=>y.k===x.hit)).length,
    lost:lost.size,stillWaiting:replaced.length,done:[0,1,2].map(n=>replaced.filter(x=>x.done===n).length),
    guard:guarded.length,guardMs:stats(guarded.map(x=>x.guardMs)),clear:guarded.filter(x=>x.packBytes<131072).length,
    advanced:advanced.length,sendMs:stats(advanced.map(x=>x.portSendMs))};
  writeFileSync(dir+'yield.json',JSON.stringify({summary,intervals,rows},null,2));
  console.log(JSON.stringify(summary));
}
for (const name of process.argv.slice(2)) analyze(name);
