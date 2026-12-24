import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const dir = 'build/midpoint/';
const read = file => readFileSync(dir + file, 'utf8').replaceAll('\r\n','\n');
function sub(source, before, after) {
  assert.ok(source.includes(before) && source.indexOf(before) === source.lastIndexOf(before), before);
  return source.replace(before, () => after);
}

function guard(source) {
  source = sub(source, 'function deferPack(ready, backlog)', 'function deferPack(ready, backlog, readWaiting)');
  source = sub(source, 'if (deferPack(ready, backlog))', 'if (deferPack(ready, backlog, readWaiting))');
  source = sub(source, '      if (now - ready.packWaitStarted >= budget) return false;', `      const elapsed = now - ready.packWaitStarted;
      if (elapsed >= budget) {
        // The last bytes of the previous upload may still need the main
        // thread. Wait only while the other read is still in progress.
        if (largeBacklog || elapsed >= uplinkPackMaxWaitMs || !readWaiting ||
            !readbacks[1] || readbacks[1].complete || !(frameInterval() < 22)) return false;
        ready.guardStart ??= now;
        if (now - ready.guardStart >= 3) return false;
      }`);
  return source;
}

function release(source) {
  source = sub(source,'            sendInput(ready);','            sendInput(ready, readWaiting);');
  source = sub(source,'    function sendInput(ready) {', '    function sendInput(ready, readWaiting) {\n      let sending;');
  source = sub(source,'      if (!active || !readWaiting || !waitingInput || readbacks.length >= readbackConcurrency) return;',
    `      if (readWaiting) drainWaiting();
    }

    function drainWaiting() {
      if (!active || !waitingInput || readbacks.length >= readbackConcurrency) return;`);
  source = sub(source,'        previous = next;\n        if (profile) {',`        previous = next;
        // Both copies are complete. Hold the private packet across send()
        // but let the pending read reuse its shared slot while the GPU is idle.
        if (readWaiting && pixels?.byteLength >= 3840 * 2160 * 1.5 && readbacks[1]?.complete &&
            waitingInput?.frame.format === 'NV12' && frameInterval() < 22 &&
            stream.bufferedAmount + packet.byteLength <= width * height * 4 && !sendBlock()) {
          sending = packet;
          ready.packet = undefined;
          releaseReadback(ready);
          drainWaiting();
        }
        if (profile) {`);
  return sub(source,'      } finally {\n        releaseReadback(ready);',
    '      } finally {\n        if (sending) recycleInput(sending);\n        else releaseReadback(ready);');
}

const bare = read('production/frame-player.js');
assert.ok(bare === readFileSync('chrome-extension/frame-player.js','utf8').replaceAll('\r\n','\n'),
  'Prepare the isolated production copy and run prepare-pressure.mjs first');
const measured = read('pressure-J/frame-player.js');
for (const [side, transform] of [['M',guard], ['F',release], ['T',s=>release(guard(s))]]) {
  const target = dir + 'pressure-' + side;
  cpSync(dir+'pressure-J',target,{recursive:true});
  writeFileSync(dir + 'bare-' + side + '.js',transform(bare));
  let s = transform(measured);
  s = sub(s,'          packSharedPixels(packet, inputPrefix, pixels);',`          if (measure) {
            timings.packStartedAt = started;
            if (ready.guardStart !== undefined) timings.guardMs = started - ready.guardStart;
          }
          packSharedPixels(packet, inputPrefix, pixels);`);
  if (side !== 'M') s = sub(s,'          drainWaiting();',`          const count = readbacks.length;
          drainWaiting();
          if (measure && readbacks.length > count) timings.advanced = true;`);
  writeFileSync(target + '/frame-player.js',s);
}
let runner = read('pressure-measure.mjs');
runner = sub(runner,"J: 'pressure-J',", "M: 'pressure-M', F: 'pressure-F', T: 'pressure-T', J: 'pressure-J',");
runner = sub(runner,"'J','K'].includes(process.env.SIDE)", "'J','K','M','F','T'].includes(process.env.SIDE)");
writeFileSync(dir+'handoff-measure.mjs',runner);
