import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const [binary, runtime, destination, ffmpeg = 'ffmpeg'] = process.argv.slice(2);
assert.ok(binary && runtime && destination,
  'Usage: node tools/check-cuda-nvenc.mjs PROBE.exe VFX_DIRECTORY NEW_REPORT_DIR [ffmpeg]');
const output = resolve(destination);
await mkdir(output);

function run(program, args, maxBuffer = 1024 * 1024) {
  const result = spawnSync(program, args, { windowsHide: true, maxBuffer, timeout: 120000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr?.toString());
  return result;
}

const probe = run(resolve(binary), [resolve(runtime), output]).stdout.toString();
const cases = [];
for (const [width, height] of [[2560, 1440], [3840, 2160]]) {
  const frameSize = width * height * 3 / 2;
  for (let round = 1; round <= 2; round++) {
    const stem = `${height}p-run${round}`;
    const stream = join(output, `${stem}.hevc`);
    const reference = await readFile(join(output, `${stem}.nv12`));
    const decoded = run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', stream, '-fps_mode', 'passthrough',
      '-pix_fmt', 'nv12', '-f', 'rawvideo', '-'], frameSize * 9).stdout;
    assert.equal(decoded.length, 8 * frameSize);
    assert.equal(reference.length, decoded.length);
    const hashes = [];
    for (let i = 0; i < 8; i++) {
      const slice = data => data.subarray(i * frameSize, (i + 1) * frameSize);
      assert.ok(slice(decoded).equals(slice(reference)), `${stem}, frame ${i}: HEVC pixels differ from CUDA input`);
      hashes.push(createHash('sha256').update(slice(decoded)).digest('hex'));
    }
    assert.equal(new Set(hashes).size, 8);
    const headers = run(ffmpeg, ['-hide_banner', '-i', stream, '-map', '0:v:0', '-c:v', 'copy',
      '-bsf:v', 'trace_headers', '-f', 'null', '-'], 8 * 1024 * 1024).stderr.toString();
    assert.match(headers, new RegExp(`Video: hevc[^\r\n]*${width}x${height}`));
    const vui = {};
    for (const field of ['video_full_range_flag', 'colour_primaries', 'transfer_characteristics', 'matrix_coefficients']) {
      const values = [...headers.matchAll(new RegExp(`\\b${field}\\s+\\d+\\s+= (\\d+)`, 'g'))].map(match => +match[1]);
      assert.ok(values.length && values.every(value => value === 1), `${stem}: incorrect ${field}`);
      vui[field] = values[0];
    }
    // HEVC NAL types 19 and 20 identify IDR pictures. Inspect only the first slice of each picture.
    const nalTypes = [];
    let nalType;
    for (const [, field, value] of headers.matchAll(/\b(nal_unit_type|first_slice_segment_in_pic_flag)\s+\d+\s+= (\d+)/g)) {
      if (field === 'nal_unit_type') nalType = +value;
      else if (value === '1') nalTypes.push(nalType);
    }
    const idrs = nalTypes.flatMap((type, i) => type === 19 || type === 20 ? [i] : []);
    assert.equal(nalTypes.length, 8);
    assert.deepEqual(idrs, [0, 4]);
    cases.push({ width, height, round, pictures: hashes.length, verifiedBytes: reference.length, idrs, vui, hashes });
  }
}
const report = { probe: probe.trim().split(/\r?\n/), cases };
await writeFile(join(output, 'summary.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ probe: report.probe, pictures: 32, verifiedBytes: cases.reduce((sum, row) => sum + row.verifiedBytes, 0) }));
