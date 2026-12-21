import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [baseline, candidate, output] = process.argv.slice(2);
assert.ok(baseline && candidate && output,
  'Usage: node tools/compare-backend-pixels.mjs BASELINE_DIR CUDA_DIR OUTPUT.json');
const [a, b] = await Promise.all([baseline, candidate].map(async directory => ({
  report: JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8')),
  pixels: await readFile(join(directory, 'before-encode.nv12')),
})));
const { width, height, sha256 } = a.report;
const luma = width * height, frameSize = luma * 3 / 2;
assert.equal(a.pixels.length, frameSize * 32);
assert.equal(b.pixels.length, a.pixels.length);
assert.equal(b.report.width, width);
assert.equal(b.report.height, height);
assert.equal(b.report.sha256, sha256);
assert.equal(a.report.pixels?.pictures, 32);
assert.equal(b.report.pixels?.pictures, 32);

const types = ['anchor', 'midpoint'], channels = ['Y', 'U', 'V'];
const limits = { anchor: [[1, 3], [2, 6], [2, 6]], midpoint: [[2, 6], [3, 8], [3, 8]] };
const histograms = types.map(() => channels.map(() => new Uint32Array(256)));
for (let frame = 0; frame < 32; frame++) {
  const start = frame * frameSize;
  const [y, u, v] = histograms[frame % 2];
  for (let i = start; i < start + luma; i++) y[Math.abs(a.pixels[i] - b.pixels[i])]++;
  for (let i = start + luma; i < start + frameSize; i += 2) {
    u[Math.abs(a.pixels[i] - b.pixels[i])]++;
    v[Math.abs(a.pixels[i + 1] - b.pixels[i + 1])]++;
  }
}

const rows = [];
for (const [type, stage] of types.entries()) {
  for (const [channel, plane] of channels.entries()) {
    const bins = histograms[type][channel], n = bins.reduce((sum, value) => sum + value, 0);
    const mean = bins.reduce((sum, value, error) => sum + error * value, 0) / n;
    let cumulative = 0;
    const p99 = bins.findIndex(value => (cumulative += value) >= Math.ceil(.99 * n));
    const max = bins.findLastIndex(Boolean);
    const [meanLimit, p99Limit] = limits[stage][channel];
    rows.push({ stage, plane, n, mean, p99, max, meanLimit, p99Limit, pass: mean <= meanLimit && p99 <= p99Limit });
  }
}
const result = { width, height, sha256, pictures: 32, rows, pass: rows.every(row => row.pass) };
await writeFile(output, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
if (!result.pass) process.exitCode = 1;
