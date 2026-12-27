import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fixture, flush, startPage } from './frame-player-fixture.mjs';
const player = readFileSync('chrome-extension/frame-player.js', 'utf8');
assert.doesNotMatch(player, /new MediaSource|function mseOutput|useCompleteOutput/);
const limits = { longSide: 3840, shortSide: 2160, frameRate: 60 };
const mime = 'video/mp4; codecs="hvc1.1.6.L156.90"';
const configs = socket => socket.sent.filter(p => typeof p === 'string').map(p => JSON.parse(p)).filter(p => p.type === 'configure');
function configure(up, down, overrides) {
  const { generation, width, height, output } = configs(up).at(-1);
  assert.equal(output, 'midpoint-v1');
  return down.receive({ generation, inputWidth: width, inputHeight: height, width, height, nv12: true, i420Input: true,
    asyncUplink: true, yuvColorV1: true, pixelFormat: 'hevc-midpoint-v1', annexB: true, mime,
    ...(configs(up).at(-1).gapReferenceV1 && {gapReferenceV1:true}), ...overrides });
}
function reply(pair, tick = 0) {
  const bytes = new ArrayBuffer(pair ? 62 : 56), view = new DataView(bytes);
  view.setUint32(32, Number(pair), true);
  view.setUint32(48, tick, true);
  view.setUint32(52, 1500, true);
  if (pair) new Uint8Array(bytes, 56).set([0,0,0,1,64,1]);
  return bytes;
}
async function submit(page, up, index) {
  const before = page.copies.length;
  page.frame(index);
  assert.equal(page.copies.length, before + 1);
  page.copies.at(-1)();
  await flush();
  const view = new DataView(up.sent.filter(x => typeof x !== 'string').at(-1));
  up.receive({ accepted: view.getFloat64(4, true) });
  return view.getUint32(0, true);
}
for (const [width,height,frame,flags] of [
  [854,480,{},2], [1280,720,{ color: { fullRange: true } },66], [1920,1080,{ format: 'I420' },8],
  [1280,720,{ format: 'I420', color: { fullRange: true } },72], [2560,1440,{},2], [3840,2160,{},2], [960,540,{ color: { primaries: 'bt470bg', matrix: 'bt470bg' } },0],
  [961,541,{ format: 'I420' },0], [800,450,{ rotation: 180 },0], [800,450,{ flip: true },0], [450,800,{ rotation: 90 },0],
  [800,450,{ crop: { x: 1 } },0], [800,450,{ format: 'RGBA' },0],
  [961,540,{ color: { matrix: 'smpte170m' }, crop: { width: 962 } },0],
  [960,541,{ color: { matrix: 'smpte170m' }, crop: { height: 542 } },0],
  [960,540,{ color: { matrix: 'smpte170m' } },34], [961,540,{},0], [960,541,{ format: 'I420' },0],
  [960,540,{ color: { matrix: 'smpte170m', fullRange: true } },98],
  [960,540,{ format: 'I420', color: { matrix: 'smpte170m' } },0],
  [960,540,{ crop: { x: 2, y: 4 } },2], [960,540,{ crop: { width: 958 } },0],
]) {
  const writes = [], probes = [], writtenFormats = [];
  const track = {
    async isConfigSupported(config) { probes.push(config); return { supported: true }; },
    async write(f) {
      writes.push([f.timestamp, f.displayWidth, f.displayHeight]);
      writtenFormats.push(f.format);
    },
  };
  const page = fixture('granted', { player, track, width, height, fps: 30, frame });
  const { session, connected } = startPage(page, limits, 'detailed');
  const [up] = page.sockets;
  up.open();
  const down = page.sockets[1]; down.open(); await configure(up, down); await connected;
  assert.equal(await submit(page, up, 10), flags | 1);
  down.receive(reply(false));
  assert.equal(await submit(page, up, 11), flags);
  down.receive(reply(true, 1500));
  assert.deepEqual({ ...probes[0] }, { codec: 'hvc1.1.6.L156.90', codedWidth: width + width % 2,
    codedHeight: height + height % 2, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true });
  assert.deepEqual(track.decoder.config, probes[0]);
  track.decoder.complete();
  for (const step of [92,17,17]) { page.advance(step); page.timeout(); await flush(); }
  assert.deepEqual(writes, [333333,350000,366667].map(t => [t,width,height]));
  // Check actual copy sources separately from the two local pictures.
  // Software I420 uploads its planes but presents the canvas snapshot.
  const uploadFormat = flags & 2 ? 'NV12' : flags & 8 ? 'I420' : 'RGBA';
  const localFormat = flags & 2 ? 'NV12' : 'RGBA';
  assert.deepEqual(page.copyFormats, [uploadFormat, uploadFormat]);
  assert.deepEqual([writtenFormats[0], writtenFormats[2]], [localFormat, localFormat]);
  assert.equal(page.openFrames, 0);
  assert.deepEqual(page.report().profile.transport.map(row => row.payloadBytes), [0, 6]);
  assert.equal(page.report().media.queued, 0);
  await submit(page, up, 12);
  down.receive(reply(true, 4500));
  const stale = track.decoder;
  await submit(page, up, 13);
  stale.error(Error('reset'));
  assert.equal(configs(up).length, 2);
  down.receive(reply(true, 7500));
  await configure(up, down);
  stale.complete();
  assert.equal(page.openFrames, 0);
  await submit(page, up, 14);
  down.receive(reply(false));
  await submit(page, up, 15);
  down.receive(reply(true, 1500));
  track.decoder.error(Error('persistent failure'));
  assert.equal(configs(up).length, 2);
  assert.equal(up.readyState, 3);
  assert.equal(page.outputVideo.srcObject, null);
  assert.equal(page.openFrames, 0);
  session.stop();
}
console.log('Unified 480p to 4K, YUV, RGBA, odd sizes, geometry, stale replies, decoder restart and repeated failure passed.');
for (const overrides of [{ pixelFormat: 'hevc-lossless' }, { annexB: false }, { nv12: false },
                         { mime: '' }, { width: 8 }, { inputHeight: 8 }, { asyncUplink: false }]) {
  const page = fixture('granted', { player });
  const { connected } = startPage(page, limits);
  const [up] = page.sockets;
  up.open();
  const down = page.sockets[1]; down.open(); await connected;
  await configure(up, down, overrides);
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
  assert.ok(!('webVfgHidden' in page.video.dataset));
}
{
  const page = fixture('granted', { player, track: false });
  const { connected } = startPage(page, limits);
  page.sockets[0].open(); page.sockets[1].open();
  await assert.rejects(connected);
  assert.equal(configs(page.sockets[0]).length, 0);
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
  assert.match(page.document.documentElement.dataset.webVfgLastStatus, /生成视频轨不可用/);
}
for (const mode of ['ended', 'noMatch', 'rejected', 'timeout', 'disconnect', 'staleWrite']) {
  let finish;
  const track = { async write() {
    if (mode === 'disconnect' || (mode === 'staleWrite' && !finish)) return new Promise(resolve => { finish = resolve; });
    if (mode === 'timeout') return new Promise(() => {});
    if (mode === 'rejected') throw Error('write failed');
  } };
  const page = fixture('granted', { player, track, fps: 30 });
  const { connected } = startPage(page, limits, 'detailed');
  const [up] = page.sockets;
  up.open();
  const down = page.sockets[1]; down.open(); await configure(up, down); await connected;
  const old = track.generator;
  if (mode === 'ended') old.onended();
  else {
    await submit(page, up, 10);
    down.receive(reply(false));
    page.advance(66); page.timeout(); await flush();
    if (mode === 'staleWrite') {
      page.document.hidden = true;
      page.document.dispatchEvent(new Event('visibilitychange'));
      page.advance(1000);
      page.timeout();
      page.document.hidden = false;
      page.document.dispatchEvent(new Event('visibilitychange'));
      assert.equal(page.openFrames, 0);
      assert.equal(configs(up).length, 1);
      assert.equal(await submit(page, up, 45), 3);
      down.receive(reply(false, 1500));
      page.advance(66); page.timeout(); await flush();
      finish();
      await flush();
      assert.equal(page.report().media.queued, 0);
      assert.equal(page.openFrames, 0);
      continue;
    }
    if (mode === 'disconnect') {
      assert.equal(page.openFrames, 1);
      down.onclose({ code: 1006 });
      assert.equal(page.openFrames, 0);
      finish();
      await flush();
      assert.equal(page.openFrames, 0);
      assert.equal(page.outputVideo.srcObject, null);
      continue;
    }
    if (mode === 'timeout') { page.advance(1000); page.timeout(); }
    if (mode === 'noMatch') {
      for (let i = 11; i <= 60 && configs(up).length === 1; ++i) {
        await submit(page, up, i);
        down.receive(reply(true, (i - 11) * 3000 + 1500));
        track.decoder.complete();
        for (const step of [51, 17]) {
          if (configs(up).length !== 1) break;
          page.advance(step); page.timeout(); await flush();
        }
      }
    }
  }
  assert.equal(configs(up).length, 2, mode);
  assert.equal(page.openFrames, 0);
  await configure(up, down);
  old.onended();
  assert.equal(up.readyState, 1);
  track.generator.onended();
  assert.equal(up.readyState, 3);
  assert.equal(page.outputVideo.srcObject, null);
  assert.ok(!('webVfgHidden' in page.video.dataset));
}
console.log('Track API absence, configuration rejection, ended, unmatched, timeout and write failure passed.');

for (const [locale, stop, expected] of [
  ['zh-CN', undefined, /不支持插帧所需的 HEVC 解码配置，原视频继续播放/],
  ['en-US', undefined, /does not support the HEVC decoding configuration.*original video keeps playing/],
  ['zh-CN', 'rejection', /无法检测 HEVC 解码支持，原视频继续播放/],
  ['zh-CN', 'user', /已恢复原始画面/],
  ['zh-CN', 'disconnect', /连接已关闭/],
  ['zh-CN', 'timeout', /初始化超时/],
]) {
  const probe = Promise.withResolvers();
  const track = { isConfigSupported: () => probe.promise };
  const page = fixture('granted', { player, track, locale });
  const { session, connected } = startPage(page, limits);
  const [up] = page.sockets;
  up.open();
  const [, down] = page.sockets;
  down.open();
  await connected;
  const checking = configure(up, down);
  page.frame(10);
  assert.equal(page.copies.length, 0);
  assert.equal(configs(up).length, 1);
  assert.equal(track.generator, undefined);
  if (stop === 'user') session.stop();
  if (stop === 'disconnect') down.onclose({ code: 1006 });
  if (stop === 'timeout') page.timeout();
  if (stop === 'rejection') probe.reject(Error('probe failed'));
  else probe.resolve({ supported: !!stop });
  await checking;
  assert.match(page.document.documentElement.dataset.webVfgLastStatus, expected);
  assert.ok(page.sockets.every(socket => socket.readyState === 3));
  assert.equal(configs(up).length, 1);
  assert.equal(track.generator, undefined);
  assert.equal(page.openFrames, 0);
  assert.ok(!('webVfgHidden' in page.video.dataset));
}

{
  const probe = Promise.withResolvers();
  const track = { isConfigSupported: config => config.codedWidth === 1920 ? probe.promise : { supported: true } };
  const page = fixture('granted', { player, track, width: 1920, height: 1080, fps: 30 });
  const { session, connected } = startPage(page, limits);
  const [up] = page.sockets;
  up.open();
  const [, down] = page.sockets;
  down.open();
  await connected;
  const oldCheck = configure(up, down);
  page.video.isConnected = false;
  const replacement = page.addVideo(1280, 720);
  page.render(600);
  for (let index = 0; index < 10; index++) page.frame(index, replacement, 601 + index * 1000 / 30);
  page.render(1200);
  assert.equal(configs(up).length, 2);
  await configure(up, down);
  const generator = track.generator;
  assert.ok(generator);
  probe.resolve({ supported: false });
  await oldCheck;
  assert.equal(track.generator, generator);
  assert.ok(page.sockets.every(socket => socket.readyState === 1));
  session.stop();
}
console.log('HEVC capability detection, original playback fallback and stale probes passed.');
