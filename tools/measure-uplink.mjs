import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const [file, presentMon, output, fps = '30'] = process.argv.slice(2);
const sourceFps = Number(fps);
assert.ok(file && presentMon && output,
  'Usage: node tools/measure-uplink.mjs <sample.mp4> <PresentMon.exe> <new-report-dir> [source-fps]');
assert.ok(Number.isInteger(sourceFps) && sourceFps >= 1 && sourceFps <= 60, 'Use an integer source frame rate up to 60 FPS.');
let extensionPath = fileURLToPath(new URL('../build/native-player/chrome-extension', import.meta.url));
await stat(join(extensionPath, 'manifest.json')).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  throw Error('Generate the development extension first with cmake --preset windows-dev.');
});
const dir = resolve(output);
await mkdir(dir);
const checkPixels = process.env.WEBVFG_UPLINK_VERIFY_PIXELS === '1';
const traceMse = process.env.WEBVFG_MSE_TRACE === '1';
const leadOverride = process.env.WEBVFG_MSE_TARGET_MS;
const startupOverride = process.env.WEBVFG_MSE_STARTUP_MS;
assert.ok(!(checkPixels && traceMse), 'Pixel and MSE trace diagnostics must run separately.');
for (const value of [leadOverride, startupOverride]) {
  assert.ok(value === undefined || (/^\d+$/.test(value) && Number(value) <= 100),
    'MSE test overrides require an integer from 0 to 100 ms.');
}
const { size } = await stat(file);
const server = createServer((request, response) => {
  if (request.url !== '/sample.mp4') {
    response.setHeader('Content-Type', 'text/html');
    return response.end('<!doctype html><title>Web VFG benchmark</title><video controls playsinline src="/sample.mp4" style="display:block;width:960px;height:540px;object-fit:contain"></video>');
  }
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
  const start = range ? +range[1] : 0;
  const end = range?.[2] ? Math.min(+range[2], size - 1) : size - 1;
  if (start > end) {
    response.writeHead(416, { 'Content-Range': `bytes */${size}` });
    return response.end();
  }
  response.writeHead(range ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1, ...(range && { 'Content-Range': `bytes ${start}-${end}/${size}` }) });
  const stream = createReadStream(file, { start, end });
  stream.on('error', error => response.destroy(error));
  response.on('close', () => stream.destroy());
  stream.pipe(response);
});
await new Promise(ready => server.listen(0, '127.0.0.1', ready));
const url = `http://127.0.0.1:${server.address().port}/`;
const chrome = spawn(`${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`, [
  '--no-first-run', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  '--disable_vp_super_resolution', '--disable_vp_auto_hdr',
  `--user-data-dir=${join(dir, 'chrome-profile')}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env: checkPixels ? { ...process.env,
  WEBVFG_INGRESS_TRACE: dir, WEBVFG_INGRESS_HASH: '1', WEBVFG_HEVC_REFERENCE: join(dir, 'before-nvenc.nv12') } : process.env });
chrome.stdio[3].on('error', () => {});
const pending = new Map();
const observers = new Map();
const media = {};
let id = 0, buffer = '', etw;
chrome.stdio[4].setEncoding('utf8');
chrome.stdio[4].on('data', data => {
  buffer += data;
  for (let split; (split = buffer.indexOf('\0')) !== -1;) {
    const message = JSON.parse(buffer.slice(0, split));
    buffer = buffer.slice(split + 1);
    pending.get(message.id)?.(message);
    observers.get(message.method)?.(message.params);
    if (message.method === 'Media.playerPropertiesChanged') {
      const player = media[message.params.playerId] ??= {};
      for (const property of message.params.properties) player[property.name] = property.value;
    }
  }
});
function command(method, params = {}, sessionId) {
  return new Promise((done, reject) => {
    const current = ++id;
    const timer = setTimeout(() => { pending.delete(current); reject(Error(`${method} timed out`)); }, 10000);
    pending.set(current, message => {
      clearTimeout(timer);
      pending.delete(current);
      if (message.error) reject(Error(`${method}: ${message.error.message}`));
      else done(message.result);
    });
    chrome.stdio[3].write(JSON.stringify({ id: current, method, params, sessionId }) + '\0');
  });
}
async function until(check, label) {
  for (let attempt = 0; attempt < 85; ++attempt) {
    const result = await check();
    if (result) return result;
    await wait(150);
  }
  throw Error(`Timed out waiting for ${label}`);
}
const attach = async targetId => (await command('Target.attachToTarget', { targetId, flatten: true })).sessionId;
async function evaluate(session, expression, userGesture = false) {
  const result = await command('Runtime.evaluate', { expression, userGesture, awaitPromise: true, returnByValue: true }, session);
  if (result.exceptionDetails) throw Error(result.result.description || result.exceptionDetails.text);
  return result.result.value;
}
async function click(session, selector) {
  const point = await until(() => evaluate(session, `(() => {
    const element=document.querySelector(${JSON.stringify(selector)}), rect=element?.getBoundingClientRect();
    return element && !element.disabled && rect.width ? {x:rect.left+rect.width/2,y:rect.top+rect.height/2} : null;
  })()`), selector);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await command('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, session);
  }
}
const qpc = () => Number(process.hrtime.bigint()) / 1e6;
const csv = join(dir, 'present.csv');

function samplePixelHashes() {
  const reader = VideoFrame.prototype.copyTo;
  const output = window.outputHashes = [];
  const sha = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte =>
    byte.toString(16).padStart(2, '0')).join('');
  new MutationObserver((records, observer) => {
    const video = document.querySelector('video[data-web-vfg]');
    if (!video) return;
    observer.disconnect();
    async function next(now, metadata) {
      const tick = Math.round(metadata.mediaTime * 90000);
      if (metadata.mediaTime < .75) video.requestVideoFrameCallback(next);
      if (tick === 0 || metadata.mediaTime >= .75) return;
      const frame = new VideoFrame(video, { timestamp: Math.round(metadata.mediaTime * 1e6) });
      try {
        const bytes = new Uint8Array(frame.allocationSize());
        await reader.call(frame, bytes);
        let nv12 = bytes;
        if (frame.format === 'I420') {
          const y = frame.visibleRect.width * frame.visibleRect.height;
          nv12 = new Uint8Array(bytes.length);
          nv12.set(bytes.subarray(0, y));
          for (let offset = 0; offset < y / 4; ++offset) {
            nv12[y + 2 * offset] = bytes[y + offset];
            nv12[y + 2 * offset + 1] = bytes[y + y / 4 + offset];
          }
        } else if (frame.format !== 'NV12') throw Error(frame.format);
        output.push([tick, await sha(nv12)]);
      } catch (err) { output.push([tick, String(err)]); }
      finally { frame.close(); }
    }
    video.requestVideoFrameCallback(next);
  }).observe(document.body, { childList: true, subtree: true });
}

try {
  const version = await command('Browser.getVersion');
  const gpuInfo = (await command('SystemInfo.getInfo')).gpu;
  for (const feature of ['disable_vp_super_resolution', 'disable_vp_auto_hdr']) assert.ok(gpuInfo.driverBugWorkarounds.includes(feature));
  if (checkPixels || leadOverride !== undefined || startupOverride !== undefined) {
    const instrumented = join(dir, 'test-extension');
    await cp(extensionPath, instrumented, { recursive: true });
    extensionPath = instrumented;
    const playerPath = join(extensionPath, 'frame-player.js');
    let player = await readFile(playerPath, 'utf8');
    if (leadOverride !== undefined) {
      const marker = /const asyncHevcTargetLeadMs = \d+;/;
      assert.match(player, marker);
      player = player.replace(marker, `const asyncHevcTargetLeadMs = ${Number(leadOverride)};`);
    }
    if (startupOverride !== undefined) {
      const marker = /const asyncHevcStartupMs = \d+;/;
      assert.match(player, marker);
      player = player.replace(marker, `const asyncHevcStartupMs = ${Number(startupOverride)};`);
    }
    if (checkPixels) {
      const marker = '        pending.push(input);';
      assert.ok(player.includes(marker));
      const append = '      output.append(new Uint8Array(data, prefixSize + 24), hevcEntries, hevcDuration / 90000);';
      assert.ok(player.includes(append));
      player = player.replace(marker, `        const hashes = JSON.parse(outputVideo.dataset.inputHashes || '[]');
        if (nv12 && hashes.length < 24) {
          const digest = await crypto.subtle.digest('SHA-256', destination);
          hashes.push([Math.round(pts * 1000), Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('')]);
          outputVideo.dataset.inputHashes = JSON.stringify(hashes);
        }
${marker}`).replace(append, `        const ticks = JSON.parse(outputVideo.dataset.outputTicks || '[]');
        if (ticks.length < 32) outputVideo.dataset.outputTicks = JSON.stringify([...ticks, ...hevcEntries.map(entry => entry.tick)].slice(0, 32));
${append}`);
    }
    await writeFile(playerPath, player);
  }
  const { id: extension } = await command('Extensions.loadUnpacked', { path: extensionPath });
  const tab = await command('Target.createTarget', { url, forTab: true });
  const page = await until(async () => (await command('Target.getTargets')).targetInfos.find(target => target.type === 'page' && target.url === url), 'sample tab');
  const session = await attach(page.targetId);
  const { windowId } = await command('Browser.getWindowForTarget', { targetId: tab.targetId });
  await command('Browser.setWindowBounds', { windowId, bounds: { windowState: 'maximized' } });
  const chromePid = (await command('SystemInfo.getProcessInfo')).processInfo.find(process => process.type === 'browser').id;
  async function foreground(raise = false) {
    for (let attempt = 0; attempt < (raise ? 3 : 1); ++attempt) {
      const child = spawn('powershell.exe', ['-NoProfile', '-File', resolve('tools/chrome-benchmark-focus.ps1'), '-ChromeProcessId', chromePid,
        ...(raise ? ['-BringToFront'] : [])], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
      if ((await once(child, 'close'))[0] === 0) return;
      if (raise) await command('Page.bringToFront', {}, session);
    }
    throw Error('The test Chrome must own the visible foreground window');
  }
  const snapshot = () => evaluate(session, `(() => {
    const source=document.querySelector('video:not([data-web-vfg])'), out=document.querySelector('[data-web-vfg]');
    out?.dispatchEvent(new Event('webvfg-measure'));
    const q=source.getVideoPlaybackQuality();
    return { now:performance.now(), pts:source.currentTime, src:source.currentSrc, audio:source.webkitAudioDecodedByteCount,
      controls:source.controls, muted:source.muted, visibility:document.visibilityState, size:[source.videoWidth,source.videoHeight],
      sourceQuality:{total:q.totalVideoFrames,dropped:q.droppedVideoFrames}, visible:out?.dataset.sourcePictureSuppressed==='true',
      status:document.documentElement.dataset.webVfgLastStatus, report:JSON.parse(out?.dataset.report||'null') };
  })()`);
  async function popup() {
    await command('Extensions.triggerAction', { id: extension, targetId: tab.targetId });
    const target = await until(async () => (await command('Target.getTargets')).targetInfos.find(target =>
      target.url === `chrome-extension://${extension}/popup.html`), 'real extension popup');
    return attach(target.targetId);
  }
  await command('Media.enable', {}, session);
  await command('Page.bringToFront', {}, session);
  await foreground(true);
  await until(() => evaluate(session, 'document.querySelector("video").readyState >= 2'), 'source decoder');
  await evaluate(session, `(() => { const video=document.querySelector('video'); video.volume=.05; void video.play(); })()`, true);
  if (checkPixels) await evaluate(session, `(${samplePixelHashes.toString()})()`);
  const menu = await popup();
  const [width, height] = (await snapshot()).size;
  const resolution = Math.max(Math.max(width, height) * 9 / 16, Math.min(width, height));
  for (const [name, minimum] of [['resolution', resolution], ['frameRate', sourceFps]]) {
    const selector = JSON.stringify(`#source-limits select[name="${name}"]`);
    const value = await until(() => evaluate(menu, `(() => {
      const select = document.querySelector(${selector});
      if (!select || select.matches(':disabled')) return;
      const option = [...select.options].find(option => Number(option.value) >= Math.max(Number(select.value), ${minimum}));
      if (!option) throw Error('The sample exceeds the supported source limits.');
      if (select.value !== option.value) {
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return option.value;
    })()`), `${name} options`);
    await until(() => evaluate(menu, `document.querySelector(${selector} + ':not(:disabled)')?.value === ${JSON.stringify(value)}`), `saved ${name} threshold`);
  }
  await until(() => evaluate(menu, "document.querySelector('#start')?.textContent==='增强当前视频' && !document.querySelector('#start').disabled"), 'enhance current video');
  const selection = await evaluate(menu, `Object.fromEntries([...document.querySelectorAll('input')].map(node=>[node.id,node.checked]))`);
  assert.deepEqual(selection, { stats: false });
  await click(menu, '#start');
  await command('Page.bringToFront', {}, session);
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1030, y: 700 }, session);
  await until(async () => {
    const state = await snapshot();
    if (state.status) throw Error(state.status);
    return state.visible;
  }, 'HEVC output');
  await foreground(true);
  await evaluate(session, "document.querySelector('[data-web-vfg]').dispatchEvent(new Event('webvfg-profile'))");
  await until(() => evaluate(session, "document.querySelector('video:not([data-web-vfg])').currentTime >= 4.8"), 'steady source segment');
  const processes = (await command('SystemInfo.getProcessInfo')).processInfo;
  const gpuPid = processes.find(process => process.type === 'GPU').id;
  let traceComplete, anchor;
  if (traceMse) {
    traceComplete = new Promise(done => observers.set('Tracing.tracingComplete', done));
    await command('Tracing.start', { categories: 'media,gpu,blink.user_timing', transferMode: 'ReturnAsStream' });
    anchor = await evaluate(session, "performance.mark('webvfg-mse-clock').startTime");
  }
  const start = await snapshot();
  const fromQpc = qpc();
  if (!checkPixels) {
    etw = spawn(resolve(presentMon), ['--process_id', String(gpuPid), '--v2_metrics', '--write_display_metadata', '--qpc_time_ms',
      '--timed', '10', '--terminate_after_timed', '--no_track_input', '--no_console_stats', '--session_name', `WebVfgUplink${process.pid}`,
      '--output_file', csv], { windowsHide: true, stdio: 'inherit' });
    assert.equal((await once(etw, 'close'))[0], 0);
  } else {
    await wait(350);
  }
  const untilQpc = qpc();
  const finish = await snapshot();
  await foreground();
  if (traceComplete) {
    await command('Tracing.end');
    const { stream, dataLossOccurred } = await traceComplete;
    assert.ok(!dataLossOccurred && stream, 'Chrome trace incomplete');
    const chunks = [];
    let part;
    do {
      part = await command('IO.read', { handle: stream, size: 1024 * 1024 });
      chunks.push(part.base64Encoded ? Buffer.from(part.data, 'base64') : Buffer.from(part.data));
    } while (!part.eof);
    await command('IO.close', { handle: stream });
    await writeFile(join(dir, 'mse-trace.json'), Buffer.concat(chunks));
  }
  const hashes = checkPixels ? await evaluate(session, `(() => {const data=document.querySelector('[data-web-vfg]').dataset;
    return { input:JSON.parse(data.inputHashes), ticks:JSON.parse(data.outputTicks), output:window.outputHashes };})()`) : undefined;
  await writeFile(join(dir, 'run.json'), JSON.stringify({ version, sourceFps, url, selection, gpuPid, fromQpc, untilQpc,
    anchor, leadOverride: leadOverride === undefined ? null : Number(leadOverride),
    startupOverride: startupOverride === undefined ? null : Number(startupOverride), media, start, finish }));
  assert.equal(finish.status, undefined);
  assert.equal(finish.report.settings.pixelFormat, 'hevc-lossless');
  assert.equal(finish.report.settings.asyncUplink, true);
  assert.ok(Math.abs(finish.report.nominalSourceFps / sourceFps - 1) < .03, 'The measured source frame rate must match the argument.');
  if (leadOverride !== undefined) assert.equal(Math.round(finish.report.media.targetLeadMs), Number(leadOverride));
  assert.equal(finish.report.transport, 'transferable');
  assert.deepEqual(finish.size, [1920, 1080]);
  assert.equal(finish.src, start.src);
  assert.equal(finish.visibility, 'visible');
  assert.ok(start.visible && finish.visible && finish.controls && !finish.muted && finish.audio > start.audio);
  assert.equal(finish.report.counters.nv12Inputs - start.report.counters.nv12Inputs, finish.report.counters.sent - start.report.counters.sent);
  for (const codec of ['h264', 'hevc']) {
    assert.ok(Object.values(media).some(player => player.kVideoDecoderName === 'D3D11VideoDecoder' &&
      JSON.parse(player.kVideoTracks ?? '[]').some(track => track.codec === codec)), `${codec} must use D3D11 hardware decode`);
  }
  const restore = await popup();
  await click(restore, '#restore');
  await command('Page.bringToFront', {}, session);
  await until(async () => {
    const state = await snapshot();
    return !state.report && state.src === start.src && state.controls && state.audio > finish.audio;
  }, 'restore original video');
  await writeFile(join(dir, 'restored.txt'), 'Original video source, audio and controls preserved.\n');
  if (checkPixels) {
    const trace = await until(async () => (await readdir(dir)).find(name => name.startsWith('ingress-')), 'backend ingress hashes');
    const { hashes: admitted } = JSON.parse(await readFile(join(dir, trace), 'utf8'));
    assert.equal(hashes.input.length, 24);
    assert.deepEqual(hashes.input, admitted);
    const reference = await readFile(join(dir, 'before-nvenc.nv12'));
    const lumaBytes = finish.size[0] * finish.size[1];
    const frameBytes = lumaBytes * 3 / 2;
    assert.equal(reference.byteLength, hashes.ticks.length * frameBytes);
    assert.ok(reference.subarray(lumaBytes, frameBytes).some(value => value !== 0),
      'The first NV12 frame has an all-zero UV plane before encoding.');
    const referenceHashes = hashes.ticks.map((_, index) => createHash('sha256')
      .update(reference.subarray(index * frameBytes, (index + 1) * frameBytes)).digest('hex'));
    const comparisons = hashes.output.flatMap(([tick, hash]) => {
      const index = hashes.ticks.indexOf(tick);
      if (index < 0 || index + 1 === referenceHashes.length) return [];
      const match = hash === referenceHashes[index] ? 'same-tick' : hash === referenceHashes[index + 1] ? 'next-frame' : 'mismatch';
      return [{ tick, index, match }];
    });
    hashes.comparisons = comparisons;
    await writeFile(join(dir, 'pixels.json'), JSON.stringify(hashes));
    const sameTick = comparisons.filter(frame => frame.match === 'same-tick').length;
    assert.ok(sameTick >= 16 && comparisons.every(frame => frame.match !== 'mismatch'), JSON.stringify(comparisons));
    console.log(`${hashes.input.length} byte-identical input NV12 frames; ${sameTick} HEVC output frames match by PTS, ${comparisons.length - sameTick} match only the next frame`);
  }
  console.log(`Saved ${join(dir, 'run.json')}`);
} finally {
  if (etw?.exitCode === null) etw.kill();
  await command('Browser.close').catch(() => chrome.kill());
  server.closeAllConnections();
  server.close();
}
