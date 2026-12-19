// Local numbered fixtures only. No network inputs, no decoder in the shipping Host.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [folder, ffmpeg = 'build/sdk-cache/ffmpeg/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe'] = process.argv.slice(2);
assert.ok(folder, 'Usage: node tools/check-compressed-source.mjs <new-dir> [ffmpeg.exe]');
await mkdir(folder);
function run(args, input, allowFailure = false) {
  const begin = performance.now();
  const result = spawnSync(ffmpeg, ['-hide_banner', '-nostdin', '-n', '-xerror', '-protocol_whitelist', 'file,pipe', ...args],
    { windowsHide: true, input, timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
  const ms = performance.now() - begin;
  if (result.error) throw result.error;
  const log = result.stderr.toString();
  if (!allowFailure) assert.equal(result.status, 0, log.slice(-1200));
  return { ms, log, data: result.stdout, exit: result.status };
}

// Only the small, 32-bit top-level boxes generated here. Split headers as well as payloads.
function split(bytes) {
  const widths = [1, 3, 7, 65537, 129, 8191];
  let pos = 0, chunk = 0, start = 0;
  const boxes = [];
  while (pos < bytes.length) {
    pos = Math.min(bytes.length, pos + widths[chunk++ % widths.length]);
    while (pos - start >= 8) {
      const size = bytes.readUInt32BE(start);
      assert.ok(size >= 8 && size <= 8 * 1024 * 1024);
      if (start + size > pos) break;
      boxes.push({ name: bytes.toString('ascii', start + 4, start + 8), data: bytes.subarray(start, start + size) });
      start += size;
    }
  }
  assert.equal(start, bytes.length, 'Incomplete box');
  const take = name => {
    const box = boxes.shift();
    assert.equal(box?.name, name);
    return box.data;
  };
  const init = Buffer.concat([take('ftyp'), take('moov')]);
  if (boxes.at(-1)?.name === 'mfra') boxes.pop();
  const segments = [];
  while (boxes.length) segments.push(Buffer.concat([take('moof'), take('mdat')]));
  return { init, segments };
}

const hardware = ['-hwaccel', 'd3d11va', '-hwaccel_output_format', 'd3d11', '-copyts'];
function decode(source, fps, first, count) {
  const stdin = Buffer.isBuffer(source);
  const { data, log, ms } = run([...hardware, '-i', stdin ? 'pipe:0' : source, '-map', '0:v:0',
    '-vf', 'hwdownload,format=nv12,showinfo=checksum=0,crop=320:2:0:16', '-fps_mode', 'passthrough',
    '-c:v', 'rawvideo', '-threads:v', '1', '-f', 'rawvideo', 'pipe:1'], stdin ? source : undefined);
  const [num, den] = log.match(/config in time_base: (\d+)\/(\d+)/).slice(1).map(Number);
  const frames = [...log.matchAll(/n:\s*(\d+) pts:\s*(-?\d+) .*?iskey:(\d) type:(\w)/g)];
  assert.equal(frames.length, count);
  assert.equal(data.length, count * 960);
  const rows = frames.map(([, n, stamp, key, type], index) => {
    assert.equal(+n, index);
    let id = 0;
    for (let bit = 0; bit < 10; bit++) if (data[960 * index + bit * 32 + 16] > 128) id |= 1 << bit;
    assert.equal(id, first + index);
    const pts = +stamp * num / den;
    assert.ok(Math.abs(id / fps - pts) < .00001, JSON.stringify({ id, pts }));
    return { id, pts, key: !!+key, type };
  });
  return { rows, ms: +ms.toFixed(2) };
}

for (const fps of [30, 60]) {
  const file = 'build/numbered-' + fps + '.mp4';
  const fragment = join(folder, fps + '.mp4');
  run(['-i', file, '-map', '0:v', '-c:v', 'copy', '-movflags', '+empty_moov+default_base_moof+frag_keyframe',
    '-frag_duration', '1000000', fragment]);
  const bytes = await readFile(fragment);
  const { init, segments } = split(bytes);
  assert.throws(() => split(bytes.subarray(0, -1)), /Incomplete box/);
  const stream = Buffer.concat([init, ...segments]);
  const direct = decode(file, fps, 0, 7 * fps);
  const pipe = decode(stream, fps, 0, 7 * fps);
  assert.deepEqual(pipe.rows, direct.rows);
  const missing = join(folder, fps + '-no-init.m4s');
  await writeFile(missing, segments[1]);
  const noInit = run([...hardware, '-i', missing, '-f', 'null', '-'], undefined, true);
  assert.notEqual(noInit.exit, 0);
  assert.match(noInit.log, /Invalid data|error reading header|trun track id/i);
  const report = { fps, bytes: stream.length, initBytes: init.length, sizes: segments.map(s => s.length),
    directMs: direct.ms, fragmentedMs: pipe.ms, pictures: pipe.rows.length, noInitRejected: true };
  // Re-encode a separate seek fixture with closed one-second GOPs and B-frame reordering.
  const bFile = join(folder, fps + '-b.mp4');
  run(['-i', file, '-map', '0:v', '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '2', '-b_strategy', '0',
    '-g', String(fps), '-keyint_min', String(fps), '-sc_threshold', '0',
    '-movflags', '+delay_moov+default_base_moof+frag_keyframe', bFile]);
  const b = split(await readFile(bFile));
  assert.equal(b.segments.length, 7);
  report.seeks = [];
  for (const sec of [4, 1]) {
    const { ms, rows } = decode(Buffer.concat([b.init, b.segments[sec]]), fps, sec * fps, fps);
    assert.ok(rows[0].key && rows.some(row => row.type === 'B'));
    const target = sec + .371;
    const usable = rows.filter(r => r.pts >= target);
    assert.equal(usable[0].id, Math.ceil(target * fps));
    report.seeks.push({ target, first: usable[0].pts, preroll: rows.length - usable.length, fullGopMs: ms });
  }
  console.log(report);
  await writeFile(join(folder, fps + '.json'), JSON.stringify({ ...report, rows: pipe.rows }));
}
