import {cpSync,readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const root='build/midpoint/';
const read=path=>readFileSync(path,'utf8').replaceAll('\r\n','\n');
function sub(s,a,b) {
  assert.ok(s.includes(a) && s.indexOf(a)===s.lastIndexOf(a),a);
  return s.replace(a,()=>b);
}
assert.equal(read(root+'production/frame-player.js'),read('chrome-extension/frame-player.js'));
// The production policy is R. Omit negotiation for legacy J/V controls.
const optIn=", gapReferenceV1: true";
for (const side of ['J','R','V','W']) {
  const path=root+'gap-'+side,control=root+'light-'+('VW'.includes(side)?'V':'J');
  cpSync(control,path,{recursive:true});
  let s=read(control+'/frame-player.js');
  if ('JV'.includes(side)) s=sub(s,optIn,'');
  s=sub(s,'bridged: input.bridged, reset: !input.previous,','keepReference: !!input.keepReference, bridged: input.bridged, reset: !input.previous,');
  s=sub(s,'const chunkStart=performance.now();','group.key=key;\n            const chunkStart=performance.now();');
  s=sub(s,'chunkMs: group.chunkMs, detached: group.detached,','key: group.key, chunkMs: group.chunkMs, detached: group.detached,');
  writeFileSync(path+'/frame-player.js',s);
}
let runner=read(root+'confirm-measure.mjs');
runner=sub(runner,"J: 'light-J', V: 'light-V'", "J: 'gap-J', V: 'gap-V', R: 'gap-R', W: 'gap-W'");
runner=sub(runner,"!['U','N','J','K','V'].includes", "!['U','N','J','K','V','R','W'].includes");
runner=sub(runner,'  assert.equal(finish.status, undefined);',[
  '  assert.equal(finish.status, undefined);',
  '  assert.equal(finish.report.settings.gapReferenceV1, "RW".includes(process.env.SIDE));',
  '  assert.ok(start.pts<5.5 && finish.pts>=14.5);'].join('\n'));
writeFileSync(root+'gap-measure.mjs',runner);

// Keep fault injection and network tracing out of all timed A/B runs.
cpSync(root+'unified-recovery',root+'gap-recovery',{recursive:true});
let recovery=read(root+'unified-recovery/frame-player.js');
recovery=sub(recovery,'outputVideo.dataset.rejectWrite =', 'outputVideo.dataset.closeDecoder =');
recovery=sub(recovery,'            decoder.decode(new EncodedVideoChunk',[
  '            if (group.cold) {',
  '              const data = document.documentElement.dataset;',
  '              data.coldStarts = (data.coldStarts || "") + (key ? "I" : "P");',
  '              if (!key) throw Error("Missing restart IDR");',
  '            }',
  '            if (element.dataset.closeDecoder) {',
  '              delete element.dataset.closeDecoder;',
  '              decoder.close();',
  '            }',
  '            decoder.decode(new EncodedVideoChunk'].join('\n'));
writeFileSync(root+'gap-recovery/frame-player.js',recovery);
runner=sub(runner,"process.env.SIDE, 'U', 'Prepare", "process.env.SIDE, 'R', 'Prepare");
runner=sub(runner,"'unified-recovery'", "'gap-recovery'");
runner=sub(runner,"['P','U'].includes", "['R'].includes");
runner=sub(runner,'traceBufferSizeInKb: 262144','traceBufferSizeInKb: 524288');
runner=sub(runner,"['media', 'gpu', 'blink.user_timing']", "['netlog','toplevel','devtools.timeline','blink.user_timing']");
runner=sub(runner,"    await trigger('study-stall');",[
  "    await evaluate(session, selectSource + '.currentTime = 3');",
  "    await evaluate(session, selectSource + '.play()', true);",
  '    await check("rewind", (s,r) => s.visible && s.pts<6 && r.epoch>finish.report.epoch && r.media.queued<5);',
  "    await trigger('study-stall');"].join('\n'));
runner=sub(runner,'    assert.equal(JSON.parse(cleanup).retainedFrames, 0);',[
  '    assert.equal(JSON.parse(cleanup).retainedFrames, 0);',
  "    const cold = await evaluate(session, 'document.documentElement.dataset.coldStarts');",
  "    await writeFile(join(dir,'cold.txt'), cold);",
  '    assert.match(cold, /^I{5,}$/);'].join('\n'));
writeFileSync(root+'gap-recovery-measure.mjs',runner);
