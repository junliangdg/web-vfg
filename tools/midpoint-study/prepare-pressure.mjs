import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const root = 'build/midpoint/';
const read = file => readFileSync(file, 'utf8').replaceAll('\r\n','\n');
const player = read(root + 'production/frame-player.js');
assert.equal(player, read('chrome-extension/frame-player.js'), 'Rebuild and prepare the isolated extension first');
function replace(s,a,b) {
  assert.ok(s.includes(a) && s.indexOf(a) === s.lastIndexOf(a), a);
  return s.replace(a, () => b);
}
// Both timed sides observe the same counters, using the existing water-level read.
let measured = replace(player,'      if (backlog < uplinkReadbackBacklog) return false;',`      if (ready.timings) {
        const t = ready.timings;
        t.firstBytes ??= backlog;
        t.packBytes = backlog;
        t.packChecks = (t.packChecks ?? 0) + 1;
        t.firstCheck ??= performance.now();
        if (backlog >= uplinkPackBacklogLimit) t.highChecks = (t.highChecks ?? 0) + 1;
      }
      if (backlog < uplinkReadbackBacklog) return false;`);
measured = replace(measured, '        ready.packRetry = undefined;', `        if (ready.timings) ready.timings.packPolls = (ready.timings.packPolls ?? 0) + 1;
        ready.packRetry = undefined;`);
measured = replace(measured, '        stream.send(packet);',`        if (timings) timings.sendBytes = stream.bufferedAmount;
        stream.send(packet);
        if (timings) timings.afterBytes = stream.bufferedAmount;`);
measured = replace(measured, '      captureSource(now, metadata, pts, duplicate);', `      const slots = readbacks.length, done = readbacks.filter(x=>x.complete).length;
      const waitingPts = waitingInput?.metadata.mediaTime * 1000;
      captureSource(now, metadata, pts, duplicate);`);
measured = replace(measured, 'record(measure.source, { at: now,', 'record(measure.source, { slots, done, waitingPts, at: now,');
const timer = '        drainCapture();\n      }, 1);\n      return true;\n    }\n\n    function drainCapture';
const candidate = replace(measured, timer, timer.replace('}, 1);', `}, largeBacklog && frameInterval() < 22 ?
        Math.max(1, Math.min(4, uplinkPackGraceMs - (now - ready.packWaitStarted))) : 1);`));
for (const [name, source] of [['J', measured], ['K', candidate],
    ['L', replace(measured,'const uplinkPackMaxWaitMs = 16;', 'const uplinkPackMaxWaitMs = 8;')]]) {
  cpSync(root + 'production', root + 'pressure-' + name, {recursive: true});
  writeFileSync(root + 'pressure-' + name + '/frame-player.js', source);
}
let runner = read(root + 'unified-measure.mjs');
runner = replace(runner, "({ U: 'production',", "({ J: 'pressure-J', K: 'pressure-K', U: 'production',");
runner = replace(runner, "!['U','N'].includes(process.env.SIDE)", "!['U','N','J','K'].includes(process.env.SIDE)");
runner = replace(runner, 'env: { ...process.env,', "env: { ...process.env, WEBVFG_UPLINK_TRACE_SOCKET_READS: '1',");
writeFileSync(root + 'pressure-measure.mjs', runner);
