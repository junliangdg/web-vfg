import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const root = 'build/midpoint/';
const policies = ['J','K','L'].map(side => {
  const source = readFileSync(root + 'pressure-' + side + '/frame-player.js', 'utf8');
  const part = (start,end) => source.slice(source.indexOf(start), source.indexOf(end,source.indexOf(start)));
  let now, retry;
  const defer = runInNewContext(part('  const uplinkReadbackBacklog','  const rgbaCopy') +
    part('    function deferPack(', '    function drainCapture(') + '\ndeferPack', {
    frameInterval: () => 1000 / 60, expired: () => false, drainCapture() {},
    performance: { now: () => now }, setTimeout(fn,ms) { retry = {fn,at:now + ms}; return 1; }
  });
  return (softAt, clearAt, wakes) => {
    const ready = {timings:{},input:{now:0}};
    now = 0;
    retry = undefined;
    let i = 0;
    while (defer(ready, now >= clearAt ? 0 : now >= softAt ? 512 * 1024 : 6 * 1024 * 1024)) {
      assert.ok(retry && now < 17);
      if (wakes[i] < retry.at) now = wakes[i++];
      else {
        now = retry.at;
        retry.fn();
      }
    }
    return {at: now, polls: ready.timings.packPolls ?? 0};
  };
});
// Simulate two possible drain histories for each wait. There is no byte
// trace in older runs. Neither case treats ACK as a measured water level.
function run(name) {
  const dir = root + name + '/';
  const r = JSON.parse(readFileSync(dir + 'run.json','utf8'));
  const p = r.finish.report.profile;
  const byId = new Map(p.transport.map(t => [t.sourceId,t]));
  assert.equal(r.sourceFps,60);
  const variants = [];
  for (const softFirst of [false,true]) {
    const rows = [];
    for (const [i,c] of p.capture.entries()) {
      if (c.pts < 5500 || c.pts >= 14500 || !c.uplinkPackWaitMs) continue;
      const prev = p.capture[i-1], t = byId.get(c.sourceId);
      const last = byId.get(prev.sourceId);
      const wait = c.uplinkPackWaitMs, pack = c.sentAt - c.portSendMs - c.packMs;
      const start = pack - wait;
      const wakes = [prev.acceptedAt,last.at,p.capture[i+1]?.copiedAt,...p.source.filter(x => x.at >= start && x.at < pack + 5)
        .map(x => x.at + x.dispatchMs)].map(at => at - start).filter(x => x > 0 && x <= 16).sort((a,b) => a-b);
      // Variation 1 stays high until the observed release or the 16 ms cap.
      // Variation 2 reaches the soft band 3 ms earlier when compatible with an 8 ms wait.
      const softAt = softFirst && wait <= 10 ? Math.max(0,wait - 3) : wait;
      const [a,b,l] = policies.map(sim => sim(softAt,wait,wakes));
      const earlier = Math.max(0,a.at - l.at);
      rows.push({pts:c.pts, a:a.polls, b:b.polls, delta:b.at - a.at, earlier,
        useful:Math.min(earlier,Math.max(0,c.sentAt - last.hostReceivedAt)),
        before:c.sentAt < last.hostReceivedAt, after:c.sentAt - earlier < last.hostReceivedAt,
        rtt:t.rttMs});
    }
    const total = k => +rows.reduce((n,x) => n + Number(x[k]),0).toFixed(2);
    variants.push({softFirst, waits:rows.length, polls:[total('a'),total('b')], delayed:rows.filter(x => x.delta > .001).length,
      delayMs:total('delta'), maxDelay:Math.max(...rows.map(x=>x.delta)), earlier:total('earlier'),
      useful:total('useful'), priorOutstanding:[total('before'),total('after')]});
  }
  console.log(JSON.stringify({name,variants}));
  writeFileSync(dir+'pressure-replay.json',JSON.stringify(variants,null,2));
}
for (const name of process.argv.slice(2)) run(name);
