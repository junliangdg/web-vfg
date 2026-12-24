import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const root = 'build/midpoint';
const path = join(root, 'extension');
cpSync('build/native-player/chrome-extension', path, { recursive: true });
const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const save = (file, data) => writeFileSync(file, data);
let s = read(join(path, 'worker.js'));
function sub(from, to) {
  assert.notEqual(s.indexOf(from), -1, from);
  assert.equal(s.indexOf(from), s.lastIndexOf(from), from);
  s = s.replace(from, () => to);
}
function replaceSection(begin, end, replacement) {
  const first = s.indexOf(begin);
  const last = s.indexOf(end, first);
  assert.ok(first >= 0 && last > first, 'Missing isolation boundary ' + begin);
  sub(s.slice(first, last), replacement);
}
sub("'com.webvfg.frames'", "'com.webvfg.midpoint_study'");
save(join(path,'worker.js'), s);
// Only isolated historical clients are read from Git. A requires the corresponding historical Host.
const production = join(root, 'production');
const control = join(root, 'control');
cpSync(path, production, { recursive: true });
cpSync(production, control, { recursive: true });
s = execFileSync('git', ['show', '264b902:chrome-extension/frame-player.js'], { encoding: 'utf8' }).replaceAll('\r\n', '\n');
save(join(control, 'frame-player.js'), s);
const output = read('tools/midpoint-study/output.js');
replaceSection('  function mseOutput(', '  function start(video, connection)', output + '\n');
sub('function releaseReadback(ready, expired = false) {','function releaseReadback(ready, expired = false) {\n      ready.original?.close();');
sub('    function report() {', `    let retainedFrames = 0, peakFrames = 0;
    function retain(decoded) {
      const frame = decoded.clone();
      peakFrames = Math.max(peakFrames, ++retainedFrames);
      return { frame, close() {
        if (!this.frame) return;
        this.frame.close();
        this.frame = undefined;
        retainedFrames--;
      }};
    }
    function report() {`);
sub('paused: video.paused, profile, media:', 'paused: video.paused, retainedFrames, peakFrames, profile, media:');
sub('      output?.dispose();', `      output?.dispose();
      document.documentElement.dataset.midCleanup = JSON.stringify({ retainedFrames, peakFrames });`);
sub('        ready.copiedAt = copiedAt;', '        ready.original = retain(decoded);\n        ready.copiedAt = copiedAt;');
sub('        pending.push(input);','        input.original = ready.original;\n        ready.original = undefined;\n        pending.push(input);');
sub('      pending.length = pendingAdmissions.length = 0;', '      for (const input of pending) input.original?.close();\n      pending.length = pendingAdmissions.length = 0;');
sub('      epoch++;','      epoch++;\n      for (const input of pending) { input.original?.close(); input.original = undefined; }');
sub("type: 'configure', width", "type: 'configure', output: 'midpoint-v1', width");
sub("configuration.pixelFormat !== 'hevc-lossless'", "configuration.pixelFormat !== 'hevc-midpoint-v1' || !configuration.annexB");
sub('output = mseOutput(', 'output = midpointOutput(');
const onFailure = "userMessage(error, 'msePlaybackFailed')), ";
replaceSection(onFailure + '() => {', '(series, row, measured = profileWindow)', onFailure);
sub('mse: [], appends:', 'writes: [], mse: [], appends:');
sub('data.byteLength <= prefixSize + 24','data.byteLength < prefixSize + 24');
sub('const count = header.getUint32(prefixSize, true);','const count = header.getUint32(prefixSize, true) + 1;');
sub('if (count !== expected)', 'if (count !== expected || (data.byteLength === 56) !== (count === 1))');
sub('if (input.epoch !== epoch || configuring || !output) return drainCapture();','if (input.epoch !== epoch || configuring || !output) { input.original?.close(); return drainCapture(); }');
sub('Array.from({ length: count }, (_, i) => header.getFloat32','Array.from({ length: count - 1 }, (_, i) => header.getFloat32');
sub('hevcEntries.push({ synthetic, tick, duration: hevcDuration, epoch: input.epoch });',
  'hevcEntries.push({ synthetic, tick, duration: hevcDuration, epoch: input.epoch, pts: synthetic ? (input.previous.pts + input.pts) / 2 : input.pts });');
sub('hevcEntries, hevcDuration / 90000);','hevcEntries, input.original, input);\n      input.original = undefined;');
save(join(path,'frame-player.js'),s);
const candidate = join(root, 'adaptive');
cpSync(path, candidate, { recursive: true });
sub('const adaptive = false;', 'const adaptive = true;');
// Read the actual backing image timestamp before overriding any metadata. A
// late rVFC can describe an image the player has already advanced past.
sub('frame = new VideoFrame(video, { timestamp: Math.round(pts * 1000) });',
  'frame = new VideoFrame(video);');
sub('      const wrapped = profile ? performance.now() - begin : undefined;', `      const actual = frame.timestamp;
      if (actual !== Math.round(pts * 1000)) {
        counters.captureClockDifferences = (counters.captureClockDifferences ?? 0) + 1;
        if (profile) record(profile.clockDifferences, { pts, actual, now });
        if (!Number.isSafeInteger(actual) || Math.abs(actual / 1000 - pts) > 80) {
          frame.close();
          return failEnhancement(t('frameProtocolMismatch'));
        }
        pts = actual / 1000;
        metadata = { ...metadata, mediaTime: actual / 1e6 };
      }
      const wrapped = profile ? performance.now() - begin : undefined;`);
sub('writes: [], mse:', 'clockDifferences: [], writes: [], mse:');
sub('if (rect.width !== inputWidth || rect.height !== inputHeight) {',
  `if (rect.width !== inputWidth || rect.height !== inputHeight ||
            ['smpte170m', 'bt470bg'].includes(decoded.colorSpace.primaries)) {`);
sub("reason: decoded !== frame ? 'geometry' : choice,", `reason: decoded === frame ? choice :
              (x || y || width !== inputWidth || height !== inputHeight ? 'geometry' : 'trackColor'),`);
save(join(candidate, 'frame-player.js'), s);

sub('const completionClock = false;', 'const completionClock = true;');
sub('clockDifferences: [], writes:', 'decodes: [], clockDifferences: [], writes:');
const paced = join(root, 'paced');
cpSync(candidate, paced, { recursive: true });
save(join(paced, 'frame-player.js'), s);
// Only E defers readback. The same pending input expires at its original
// deadline. Never extend the hold by restarting it on another decoder job.
sub('    function deferReadback() {', `    function decoderWait() {
      if (width * height < 3840 * 2160) return 0;
      const submitted = output?.decodeStarted;
      if (submitted === undefined) return 0;
      return Math.max(0, submitted + 2 - performance.now());
    }
    function deferReadback() {`);
sub('const waitToRead = !blocked && !retained && deferReadback();', `const gpuWait = !blocked && !retained ? decoderWait() : 0;
      const waitToRead = !blocked && !retained && (gpuWait > 0 || deferReadback());`);
sub('readbackUntil: waitToRead ?', 'gpuUntil: gpuWait ? performance.now() + gpuWait : 0, readbackUntil: waitToRead ?');
sub("startBlock(waitingInput, blocked ?? 'readbackBacklog');", "startBlock(waitingInput, gpuWait ? 'decodeWait' : blocked ?? 'readbackBacklog');");
sub('        if (waitingInput.readbackUntil >', `        if (waitingInput.gpuUntil === undefined) {
          const grace = decoderWait();
          waitingInput.gpuUntil = grace ? performance.now() + grace : 0;
          if (grace) counters.deferredAfterBusy = (counters.deferredAfterBusy ?? 0) + 1;
        }
        if (waitingInput.gpuUntil > performance.now() && decoderWait()) return retryReadback();
        if (waitingInput.readbackUntil >`);
sub('gpuUntil: gpuWait ? performance.now() + gpuWait : 0,', 'gpuUntil: blocked ? undefined : gpuWait ? performance.now() + gpuWait : 0,');
const staggered = join(root, 'staggered');
cpSync(paced, staggered, { recursive: true });
save(join(staggered, 'frame-player.js'), s);

// Failure injection is only present in a separate local recovery test copy.
const recoverySide = (process.env.STUDY_RECOVERY ?? 'U').replace(/^P$/, 'U');
const unified = recoverySide === 'U';
const recovery = join(root, recoverySide === 'U' ? 'unified-recovery' : 'recovery');
assert.ok(['C', 'D', 'E', 'P', 'U'].includes(recoverySide));
const recoveryBase = { C: candidate, D: paced, E: staggered, P: production, U: production }[recoverySide];
s = read(join(recoveryBase, 'frame-player.js'));
cpSync(recoveryBase, recovery, { recursive: true });
sub('    const events = { signal: listeners.signal };', `    const events = { signal: listeners.signal };
    outputVideo.addEventListener('study-stall', () => { outputVideo.dataset.stall = '1'; }, events);
    outputVideo.addEventListener('study-configure', configure, events);
    outputVideo.addEventListener('study-disconnect', () => stream.breakLink(), events);`);
sub('      get bufferedAmount()', '      breakLink() { downlink.close(); },\n      get bufferedAmount()');
if (unified) {
  sub("outputVideo.addEventListener('study-configure', configure, events);", `outputVideo.addEventListener('study-configure', configure, events);
    outputVideo.addEventListener('study-fallback', () => { outputVideo.dataset.rejectWrite = '1'; }, events);`);
  sub('try { pending = writing = writer.write(frame); }', `try {
          if (element.dataset.rejectWrite) {
            delete element.dataset.rejectWrite;
            throw Error('Simulated generator failure');
          }
          pending = writing = writer.write(frame);
        }`);
  const retain = '        ready.original = anchor.clone();';
  sub(retain, retain + `
        if (ready.original) {
          const saved = ready.original, close = saved.close.bind(saved);
          retainedFrames++;
          saved.close = () => { retainedFrames--; close(); };
        }`);
  sub('    function report() {', '    let retainedFrames = 0;\n    function report() {');
  sub('paused: video.paused, profile, media:', 'paused: video.paused, retainedFrames, profile, media:');
  sub('      report();\n      output?.dispose();', '      report();\n      output?.dispose();\n      document.documentElement.dataset.midCleanup = JSON.stringify({ retainedFrames });');
}
sub('pending = writing = writer.write(frame);', `pending = writing = writer.write(frame);
          if (element.dataset.stall) {
            delete element.dataset.stall;
            pending = writing = pending.then(() => new Promise(done => setTimeout(done, 720)));
          }`);
save(join(recovery, 'frame-player.js'), s);

s = read('tools/measure-uplink.mjs');
sub("fileURLToPath(new URL('../build/native-player/chrome-extension', import.meta.url))",
  "resolve('build/midpoint', process.env.MID_RECOVERY === '1' ? 'recovery' : ({ A: 'control', B: 'extension', C: 'adaptive', D: 'paced', E: 'staggered', P: 'production' })[process.env.SIDE])");
sub('const sourceFps = Number(fps);', `if (process.env.MID_RECOVERY === '1') assert.equal(process.env.SIDE, '${recoverySide}', 'Prepare the requested recovery build first');
const sourceFps = Number(fps);`);
sub("'webvfg-mse-clock'", "'webvfg-display-clock'");
sub("'--v2_metrics', '--write_display_metadata',", "'--v1_metrics',");
sub('JSON.stringify({ version, sourceFps', 'JSON.stringify({ side: process.env.SIDE, version, sourceFps');
sub("  assert.equal(finish.report.settings.pixelFormat, 'hevc-midpoint-v1');",
  "  if (process.env.SIDE === 'A') assert.equal(finish.report.settings.pixelFormat, 'hevc-lossless');\n  else {\n    assert.equal(finish.report.settings.pixelFormat, 'hevc-midpoint-v1');");
sub('  assert.equal(finish.report.settings.asyncUplink, true);', '  }\n  assert.equal(finish.report.settings.asyncUplink, true);');
sub('  const restore = await popup();', read('tools/midpoint-study/recovery.js') + '\n  else {\n  const restore = await popup();');
sub('  }, \'restore original video\');', "  }, 'restore original video');\n  }");
sub('if (state.status) throw Error(state.status);', "if (!state.visible) await writeFile(join(dir, 'startup.json'), JSON.stringify(state));\n    if (state.status) throw Error(state.status);");
sub("  await writeFile(join(dir, 'restored.txt')", `  if (process.env.SIDE !== 'A' && (process.env.SIDE !== 'P' || process.env.MID_RECOVERY === '1')) {
    const cleanup = await evaluate(session, 'document.documentElement.dataset.midCleanup');
    await writeFile(join(dir, 'cleanup.json'), cleanup);
    assert.equal(JSON.parse(cleanup).retainedFrames, 0);
  }
  await writeFile(join(dir, 'restored.txt')`);
save(join(root, 'measure.mjs'), s);
function unifiedScript(script) {
  return script.replace("'recovery' : ({ A:", "'unified-recovery' : ({ U: 'production', N: 'prior', A:")
    .replace("process.env.SIDE, '" + recoverySide + "', 'Prepare", "process.env.SIDE, 'U', 'Prepare")
    .replace("process.env.SIDE !== 'P' ||", "!['U','N'].includes(process.env.SIDE) ||");
}
save(join(root, 'unified-measure.mjs'), unifiedScript(s));
// Pixel reads must never be mixed with the timing window.
sub("media-src 'self' blob:;", "media-src 'self' blob: http://127.0.0.1:*;");
replaceSection('  if (youtube) {\n    await evaluate(session, `${selectSource}.currentTime = 9',
  "  console.log(`Saved ${join(dir, 'run.json')}`);", read('tools/midpoint-study/compat.js') + '\n');
sub("  console.log(`Saved ${join(dir, 'run.json')}`);", "  console.log('Saved colour checks');");
save(join(root, 'compat.mjs'), s);
save(join(root, 'unified-compat.mjs'), unifiedScript(s));

// Keep the same DXGI matching and ambiguity rules. In a MediaStream both ranges
// are valid, and the MS compositor reports Timestamp instead of a frame string.
s = read('tools/display-frames.mjs');
sub("e.args?.frame?.includes('range:FULL')", "(run.generator ? /range:(FULL|LIMITED)/.test(e.args?.frame) : e.args?.frame?.includes('range:FULL'))");
sub('const submits = renderer.filter', 'let submits = renderer.filter');
sub("const selected = renderer.filter(e => e.name === 'VideoFrameCompositor::SetCurrentFrame' && full(e));",
  `const selected = run.generator ? renderer.filter(e => e.name === 'WebMediaPlayerMSCompositor::SetCurrentFrame') :
    renderer.filter(e => e.name === 'VideoFrameCompositor::SetCurrentFrame' && full(e));`);
sub('const selectionTimes = Object.groupBy(selected, frameStamp);',
  `const selectionTimes = Object.groupBy(selected, run.generator ? e => e.args.Timestamp : frameStamp);
  if (run.generator) submits = submits.filter(s => {
    const selection = one(selectionTimes[frameStamp(s)] ?? []);
    return selection && selection.tid === s.tid && selection.ts <= s.ts;
  });`);
sub('selected: distinct(selected)', 'selected: run.generator ? new Set(selected.filter(e => within(e.ts)).map(e => e.args.Timestamp)).size : distinct(selected)');
save(join(root, 'display.mjs'), s);
