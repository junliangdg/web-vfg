import { cpSync,readFileSync,writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const root='build/midpoint/';
const read=name=>readFileSync(root+name,'utf8').replaceAll('\r\n','\n');
function sub(s,a,b) {
  assert.ok(s.includes(a) && s.indexOf(a)===s.lastIndexOf(a),a);
  return s.replace(a,()=>b);
}
assert.ok(read('production/frame-player.js')===readFileSync('chrome-extension/frame-player.js','utf8').replaceAll('\r\n','\n'));
assert.ok(read('pressure-J/worker.js').includes("'com.webvfg.midpoint_study'"));
cpSync(root+'pressure-J',root+'pause-study',{recursive:true});
let page=read('pressure-J/frame-player.js');
page=sub(page,'    const quality = () => ({ held,',
  '    const quality = () => ({ transferred, chunks, held,');
page=sub(page,'    function startDecoder() {',
  "    let transferred=0, chunks=0;\n    function startDecoder() {");
page=sub(page,'  function midpointOutput(',
  "  let movePayload=false;\n  function midpointOutput(");
page=sub(page,"    outputVideo.addEventListener('webvfg-measure', report, events);",
  "    outputVideo.addEventListener('webvfg-move', () => { movePayload=true; }, events);\n    outputVideo.addEventListener('webvfg-measure', report, events);");
page=sub(page,"            decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data: bytes }));",
  srcChunk());
function srcChunk() {
  return ["            const chunkStart=performance.now();",
    "            const init={ type: key ? 'key' : 'delta', timestamp, data: bytes };",
    "            if (movePayload) init.transfer=[bytes.buffer];",
    "            const size=bytes.byteLength;",
    "            const chunk=new EncodedVideoChunk(init);",
    "            group.chunkMs=performance.now()-chunkStart;",
    "            group.detached=bytes.buffer.byteLength===0;",
    "            if (chunk.byteLength!==size) throw Error('HEVC payload length');",
    "            chunks++;",
    "            if (group.detached) transferred++;",
    "            decoder.decode(chunk);"].join('\n');
}
page=sub(page,'anchor: group.entries[1].pts, submitted: group.submitted, ready, delay',
  'chunkMs: group.chunkMs, detached: group.detached, anchor: group.entries[1].pts, submitted: group.submitted, ready, delay');
writeFileSync(root+'pause-study/frame-player.js',page);
// Separate browser profiles, with ownership fixed from the first reply.
// Do not expose the old mid-run switch in either lightweight build.
for (const side of ['J','V']) {
  const dest=root+'light-'+side;
  cpSync(root+'pressure-J',dest,{recursive:true});
  const fixed=sub(page,'  let movePayload=false;', '  const movePayload='+(side==='V')+';');
  writeFileSync(dest+'/frame-player.js',sub(fixed,
    "    outputVideo.addEventListener('webvfg-move', () => { movePayload=true; }, events);\n",''));
}
let light=read('pressure-measure.mjs');
light=sub(light,"J: 'pressure-J'", "J: 'light-J', V: 'light-V'");
light=sub(light,"!['U','N','J','K'].includes", "!['U','N','J','K','V'].includes");
writeFileSync(root+'confirm-measure.mjs',light);
light=sub(light,'traceBufferSizeInKb: 262144','traceBufferSizeInKb: 524288');
light=sub(light,"['media', 'gpu', 'blink.user_timing']", "['media','gpu','blink.user_timing','toplevel','v8']");
light=sub(light,'const traceTasks =',
  "assert.ok(traceMse && !traceChrome && ['J','V'].includes(process.env.SIDE));\nconst traceTasks =");
writeFileSync(root+'light-measure.mjs',light);
let runner=read('pressure-measure.mjs');
runner=sub(runner,"J: 'pressure-J'", "J: 'pause-study'");
runner=sub(runner,'await mkdir(dir);',
  "assert.ok(!youtube && process.env.WEBVFG_MSE_TRACE==='1' && sourceFps===60 && process.env.SIDE==='J');\nawait mkdir(dir);");
runner=sub(runner,'traceBufferSizeInKb: 262144','traceBufferSizeInKb: 1048576');
runner=sub(runner,"['media', 'gpu', 'blink.user_timing']",
  "['media','gpu','blink.user_timing','toplevel','toplevel.flow','mojom','ipc','netlog','devtools.timeline','v8','disabled-by-default-v8.gc','disabled-by-default-v8.gc_stats']");
// Record both cohorts under one Chrome Tracing.start. Reset measurements and
// seek between cohorts, allowing > 2 s of pre-roll before the second window.
const start=runner.indexOf('    anchor = await evaluate(session,');
const end=runner.indexOf('  if (sampleNv12) {',start);
assert.ok(start>0 && end>start);
runner=runner.slice(0,start)+`  }
  const runs=[];
  let start,finish,fromQpc,untilQpc;
  for (const side of ['J','V']) {
    if (side==='V') {
      await evaluate(session, "(() => {const v=document.querySelector('video:not([data-web-vfg])'),out=document.querySelector('[data-web-vfg]'); out.dispatchEvent(new Event('webvfg-profile-stop'));out.dispatchEvent(new Event('webvfg-move'));v.currentTime=2;})()");
      await until(()=>evaluate(session, "(() => {const v=document.querySelector('video:not([data-web-vfg])');return !v.seeking && v.currentTime<4 && v.readyState>=3;})()"),'second pass');
      await evaluate(session, "document.querySelector('[data-web-vfg]').dispatchEvent(new Event('webvfg-profile'))");
      await until(()=>evaluate(session, "document.querySelector('video:not([data-web-vfg])').currentTime>=4.8"),'second pre-roll');
    }
    anchor=await evaluate(session, "performance.mark('webvfg-display-clock').startTime");
    start=await snapshot();
    fromQpc=qpc();
    etw=spawn(resolve(presentMon), ['--process_id',String(gpuPid),'--v1_metrics','--qpc_time_ms','--timed','10',
      '--terminate_after_timed','--no_track_input','--no_console_stats','--session_name','WebVfgPause'+process.pid+side,
      '--output_file',join(dir,side+'.csv')], {windowsHide:true,stdio:'inherit'});
    assert.equal((await once(etw,'close'))[0],0);
    untilQpc=qpc();
    finish=await snapshot();
    await foreground();
    const run={side,version,sourceFps,sample:resolve(file),selection,gpuPid,fromQpc,untilQpc,
      expectedTransport,loopbackPermission,strictCsp,anchor,readbackSlots,testUpload:process.env.WEBVFG_TEST_UPLOAD,start,finish};
    await writeFile(join(dir,side+'.json'),JSON.stringify(run));
    runs.push(run);
    console.log(side,start.pts,finish.pts,finish.report?.media?.transferred,finish.report?.media?.chunks);
  }
`+runner.slice(end);
runner=sub(runner,'    const chunks = [];\n    let part;',"    const trace = await (await import('node:fs/promises')).open(join(dir,'pause-trace.json'),'wx');\n    let part;");
runner=sub(runner,"      chunks.push(part.base64Encoded ? Buffer.from(part.data, 'base64') : Buffer.from(part.data));",
  "      await trace.writeFile(part.base64Encoded ? Buffer.from(part.data, 'base64') : Buffer.from(part.data));");
runner=sub(runner,"    await writeFile(join(dir, traceChrome ? 'chrome-uplink-trace.json' : 'mse-trace.json'), Buffer.concat(chunks));",'    await trace.close();');
const save=runner.indexOf("  await writeFile(join(dir, 'run.json')"), check=runner.indexOf('  assert.equal(finish.status',save);
assert.ok(save>0 && check>save);
runner=runner.slice(0,save)+`  for (const {start,finish} of runs) {
    assert.ok(start.pts<5.5 && finish.pts>=14.5 && start.visible && finish.visible && finish.audio>start.audio);
    assert.equal(start.report.counters.resets,finish.report.counters.resets);
    assert.equal(finish.report.settings.pixelFormat,'hevc-midpoint-v1');
    assert.equal(finish.report.media.acquired-finish.report.media.released,finish.report.media.held);
  }
`+runner.slice(check);
runner=sub(runner,"join(dir, 'run.json')", "join(dir, 'pause-trace.json')");
writeFileSync(root+'pause-measure.mjs',runner);
