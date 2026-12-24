import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { nativeFixture } from './native-host-fixture.mjs';

const large = process.argv.includes('--midpoint');
const [directory, executable, hostPath] = process.argv.slice(2).filter(arg => arg !== '--midpoint');
const dir = resolve(directory ?? 'build/native-colors-' + Date.now());
await mkdir(dir);
const ffmpeg = executable ?? 'ffmpeg';
const outPath = join(dir, 'native-before-encode.nv12');
const { host, closed, rpc, socket } = await nativeFixture({
  WEBVFG_INGRESS_TRACE: dir, WEBVFG_INGRESS_HASH: '1', WEBVFG_HEVC_REFERENCE: outPath,
}, hostPath && resolve(hostPath));
function event(socket, name) {
  const failure = Error('Missing ' + name + ' on ' + new URL(socket.url).pathname);
  return once(socket, name, { signal: AbortSignal.timeout(15000) }).catch(cause => {
    failure.cause = cause;
    throw failure;
  });
}
const [width, height] = large ? [2560, 1440] : [1024, 576];
const lumaSize = width * height, bytes = lumaSize * 3 / 2;
const hash = data => createHash('sha256').update(data).digest('hex');
const decode = value => value < .081 ? value / 4.5 : ((value + .099) / 1.099) ** (1 / .45);
const encode = value => value < .018 ? 4.5 * value : 1.099 * value ** .45 - .099;
const matrices = {
  bt709: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  smpte170m: [[.939542064,.050181357,.010276579],[.017772223,.965792862,.016434914],[-.001621600,-.004369750,1.005991350]],
  bt470bg: [[1.044043209,-.044043209,0],[0,1,0],[0,.011793378,.988206622]],
};
const round = value => Math.round(Math.min(255, Math.max(0, value)));
function reference([y, cb, cr], { bt601, full, primaries }) {
  const [kr, kb] = bt601 ? [.299, .114] : [.2126, .0722];
  const lum = (y - (full ? 0 : 16)) / (full ? 255 : 219);
  const u = (cb - 128) / (full ? 255 : 224), v = (cr - 128) / (full ? 255 : 224);
  const red = lum + 2 * (1 - kr) * v, blue = lum + 2 * (1 - kb) * u;
  let rgb = [red, (lum - kr * red - kb * blue) / (1 - kr - kb), blue];
  if (primaries !== 'bt709') {
    const linear = rgb.map(value => Math.sign(value) * decode(Math.abs(value)));
    rgb = matrices[primaries].map(row => encode(Math.max(0, Math.min(1, row.reduce((sum, value, index) => sum + value * linear[index], 0)))));
  }
  const [r, g, b] = rgb.map(value => round(value * 255) / 255);
  const y709 = .2126 * r + .7152 * g + .0722 * b;
  return [round(y709 * 255), round(128 + 255 * (b - y709) / (2 * (1 - .0722))), round(128 + 255 * (r - y709) / (2 * (1 - .2126)))];
}
const samples = [];
for (const layout of [2, 8]) {
  for (const [index, primaries] of Object.keys(matrices).entries()) {
    for (const bt601 of [false, true]) {
      for (const full of [false, true]) {
        samples.push({ bt601, full, primaries, layout,
          flags: layout | (bt601 ? 32 : 0) | (full ? 64 : 0) | (index << 7) });
      }
    }
  }
}
function bars(sample) {
  const colors = [[sample.full ? 0 : 16,128,128],[sample.full ? 255 : 235,128,128],
    [128,128,128],[81,103,190],[152,85,58],[125,193,100],[170,145,175],[68,170,110]];
  const payload = Buffer.alloc(bytes);
  const barWidth = width / colors.length;
  for (let row = 0; row < height; row++) {
    for (const [index, color] of colors.entries()) {
      payload.fill(color[0], row * width + index * barWidth, row * width + (index + 1) * barWidth);
      if (row % 2) continue;
      const offset = row / 2 * width + index * barWidth;
      if (sample.layout === 2) {
        payload.fill(Buffer.from(color.slice(1)), lumaSize + offset, lumaSize + offset + barWidth);
      } else {
        const u = lumaSize + offset / 2, v = u + lumaSize / 4;
        payload.fill(color[1], u, u + barWidth / 2);
        payload.fill(color[2], v, v + barWidth / 2);
      }
    }
  }
  return { payload, colors };
}
let up, down;
try {
  const session = await rpc('start', { width, height });
  assert.equal(session.error, undefined);
  up = socket(session.port, 'frames', session.directTicket); await event(up, 'open');
  down = socket(session.outputPort, 'output', session.outputTicket); await event(down, 'open');
  const configPending = event(down, 'message');
  up.send(JSON.stringify({ type: 'configure', generation: 1, width, height, output: 'midpoint-v1' }));
  const config = JSON.parse((await configPending)[0].data);
  assert.equal(config.yuvColorV1, true, config.error);
  assert.equal(config.nv12, true);
  assert.equal(config.i420Input, true);
  assert.ok(config.annexB && config.pixelFormat === 'hevc-midpoint-v1');
  const chunks = [];
  const expectedHashes = [];
  const expectedColors = [];
  let index = 0;
  async function sendSample(flags, payload, reset) {
    const pts = index++ / 30;
    const header = Buffer.alloc(12);
    header.writeUInt32LE(flags | Number(reset));
    header.writeDoubleLE(pts, 4);
    const ack = event(up, 'message'), result = event(down, 'message');
    up.send(Buffer.concat([header, payload]));
    assert.equal(JSON.parse((await ack)[0].data).accepted, pts);
    const data = Buffer.from((await result)[0].data);
    if (flags && expectedHashes.length < 24) expectedHashes.push([Math.round(pts * 1e6), hash(payload)]);
    assert.equal(data.readUInt32LE(32), Number(!reset));
    assert.equal(data.length === 56, reset);
    if (!reset) chunks.push(data.subarray(56));
  }
  // A static pair yields one generated picture with known reference colours.
  for (const sample of large ? [samples[0]] : samples) {
    const { payload, colors } = bars(sample);
    await sendSample(sample.flags, payload, true);
    for (let i = 0; i < (large ? 15 : 1); i++) {
      await sendSample(sample.flags, payload, false);
      expectedColors.push({ flags: sample.flags, colors: colors.map(color => reference(color, sample)) });
    }
  }
  for (const [flags, value] of large ? [] : [[0, 63], [2 | 64, 197]]) {
    const payload = Buffer.alloc(flags ? bytes : lumaSize * 4, 128);
    if (!flags) payload.fill(Buffer.from([value, value, value, 0]));
    else payload.fill(value, 0, lumaSize);
    await sendSample(flags, payload, true);
    await sendSample(flags, payload, false);
    expectedColors.push({ flags, colors: Array(8).fill([value, 128, 128]) });
  }
  // Push the last 4 KiB of the buffered development dump out before forcing a disconnect.
  const extra = Buffer.alloc(12 + bytes, 128);
  extra.writeUInt32LE(2);
  extra.writeDoubleLE(index / 30, 4);
  const flushAck = event(up, 'message'), flushOutput = event(down, 'message');
  up.send(extra);
  await Promise.all([flushAck, flushOutput]);
  if (large) expectedHashes.push([Math.round(index / 30 * 1e6), hash(extra.subarray(12))]);
  // Reject the retired mode bit on NV12 or colour flags on RGB before granting credit.
  const invalid = Buffer.alloc(12 + (large ? bytes : lumaSize * 4), 128);
  invalid.writeUInt32LE(large ? 512 | 2 : 32);
  invalid.writeDoubleLE(2, 4);
  const error = event(down, 'message');
  let unexpectedAck = false;
  up.addEventListener('message', () => { unexpectedAck = true; });
  const closing = event(down, 'close');
  up.send(invalid);
  assert.equal(JSON.parse((await error)[0].data).errorCode, 'invalid_frame');
  assert.equal((await closing)[0].code, 1011);
  assert.equal(unexpectedAck, false);
  await rpc('stop', { sessionId: session.sessionId });
  host.stdin.end();
  await closed;
  const ingressFile = (await readdir(dir)).find(name => /^ingress-.+\.json$/.test(name));
  const ingress = JSON.parse(await readFile(join(dir, ingressFile), 'utf8'));
  assert.deepEqual(ingress.hashes, expectedHashes);
  const beforeEncode = (await readFile(outPath)).subarray(0, expectedColors.length * bytes);
  assert.equal(beforeEncode.length, expectedColors.length * bytes);
  for (const [frame, expected] of expectedColors.entries()) {
    const actual = expected.colors.map((_, index) => {
      const row = height / 2, column = width / 8 * index + width / 16;
      return [beforeEncode[frame * bytes + row * width + column],
        beforeEncode[frame * bytes + lumaSize + row / 2 * width + column],
        beforeEncode[frame * bytes + lumaSize + row / 2 * width + column + 1]];
    });
    expected.actual = actual;
    expected.maxError = Math.max(...actual.flatMap((pixel, index) => pixel.map((value, channel) => Math.abs(value - expected.colors[index][channel]))));
    assert.ok(expected.maxError <= 3, JSON.stringify(expected));
  }
  const streamPath = join(dir, 'native-colors.hevc');
  await writeFile(streamPath, Buffer.concat(chunks));
  const decoded = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', streamPath, '-fps_mode', 'passthrough', '-pix_fmt', 'nv12', '-f', 'rawvideo', '-'],
    { windowsHide: true, maxBuffer: (expectedColors.length + 1) * bytes });
  assert.equal(decoded.status, 0, decoded.error?.message ?? decoded.stderr?.toString());
  assert.ok(beforeEncode.equals(decoded.stdout), 'HEVC output differs from encode input');
  const report = { inputHashes: expectedHashes, colors: expectedColors, hevcRoundTripBytes: beforeEncode.length };
  await writeFile(join(dir, 'native-colors.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ingress: expectedHashes.length, colorMaxErrors: expectedColors.map(row => row.maxError), hevcRoundTripBytes: beforeEncode.length }));
} finally {
  up?.close(); down?.close();
  if (!host.stdin.writableEnded) host.stdin.end();
  await closed;
}

