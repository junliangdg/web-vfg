import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { protectTail, selectiveYield } from './contention-rules.mjs';

const dir = 'build/midpoint/';
const read = name => readFileSync(name,'utf8').replaceAll('\r\n','\n');
const source = read('chrome-extension/frame-player.js');
assert.ok(source===read(dir+'production/frame-player.js'),'Refresh isolated production copy first');
function replace(s,a,b) {
  assert.ok(s.includes(a) && s.indexOf(a)===s.lastIndexOf(a),a);
  return s.replace(a,()=>b);
}
const tail = replace(source,'      if (now - ready.packWaitStarted >= budget) return false;',`      const elapsed = now - ready.packWaitStarted;
      if (elapsed >= budget) {
        if (largeBacklog || elapsed >= uplinkPackMaxWaitMs || !(frameInterval() < 22)) return false;
        ready.tailUntil ??= now + protectTail(backlog,elapsed);
        if (now >= ready.tailUntil) return false;
      }`);
let gpu = replace(source,'    let waitingInput;',`    let lastCompletion, lastDuration;
    let waitingInput;`);
gpu = replace(gpu,'      get pendingFragments()', '      get pendingDecode() { return decoding.size; },\n      get pendingFragments()');
gpu = replace(gpu,'      epoch++;','      epoch++;\n      lastCompletion = lastDuration = undefined;');
gpu = replace(gpu,'        const copyingAt = measure ? performance.now() : 0;', '        const copyingAt = performance.now();');
gpu = replace(gpu,'        ready.copiedAt = copiedAt;',`        if (copiedAsync) {
          lastCompletion = copiedAt;
          lastDuration = copiedAt-copyingAt;
        }
        ready.copiedAt = copiedAt;`);
gpu = replace(gpu,'retained, segment = pairSegment) {','retained, segment = pairSegment, yielded = false) {');
gpu = replace(gpu,'      const waitToRead = !blocked && !retained && deferReadback();',`      const at = performance.now();
      const gpuWait = !blocked && !yielded && readbacks.length === 1 && width === 3840 && height === 2160 &&
        decoded.format === 'NV12' && frameInterval() < 22 && selectiveYield({
          pending: !readbacks[0].complete && readbacks[0].input.epoch === epoch,
          held: at-now, sinceComplete: at-lastCompletion, lastCopy: lastDuration, decoding: output.pendingDecode
        });
      const waitToRead = gpuWait || (!blocked && !retained && deferReadback());`);
gpu = replace(gpu,'          readbackUntil: waitToRead ?',`          gpuUntil: gpuWait ? at+gpuWait : undefined,
          readbackUntil: waitToRead ?`);
gpu = replace(gpu,'      const { frame, now, metadata, wrapped, segment } = waitingInput;',
  '      const { frame, now, metadata, wrapped, segment, gpuUntil } = waitingInput;');
gpu = replace(gpu,'        if (waitingInput.readbackUntil > performance.now() && deferReadback()) return retryReadback();',
`        if (gpuUntil !== undefined) {
          const until = Math.min(gpuUntil, (lastCompletion ?? -Infinity)+1);
          const at = performance.now();
          if (at < gpuUntil && ((readbacks.length && !readbacks[0].complete) || at < until)) return retryReadback();
        } else if (waitingInput.readbackUntil > performance.now() && deferReadback()) return retryReadback();`);
gpu = replace(gpu,'frame, wrapped, true, segment)) counters.drainedFrames++;',
  'frame, wrapped, true, segment, gpuUntil !== undefined)) counters.drainedFrames++;');
for (const [side,js,fn] of [['R',tail,protectTail],['G',gpu,selectiveYield]]) {
  const script = replace(js,'    function deferPack(', '    '+fn.toString()+'\n    function deferPack(');
  writeFileSync(dir+'contention-'+side+'.js',script);
}
