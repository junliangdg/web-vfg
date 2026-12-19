// Compare Y planes decoded with extractplanes=y and passthrough timestamps.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const [full, baseline, current] = process.argv.slice(2);
const size = 1280 * 720;
const report = name => JSON.parse(readFileSync(name + '.json', 'utf8'));
const reference = report(full), a = report(baseline), b = report(current);
assert.equal(reference.summary.count, reference.groups.length);
assert.equal(reference.summary.pictures, 2 * reference.groups.length - 1);
assert.equal(a.summary.replay.pairing, 'baseline');
assert.equal(b.summary.replay.pairing, 'current');
assert.deepEqual(a.groups.map(g => g.pts), b.groups.map(g => g.pts));
function luma(name, pictures) {
  const bytes = readFileSync(name + '.y');
  assert.equal(bytes.length, size * pictures);
  return index => {
    assert.ok(index >= 0 && index < pictures);
    return bytes.subarray(index * size, (index + 1) * size);
  };
}
function error(groundTruth, candidate) {
  let sum = 0;
  for (let i = 0; i < size; i++) sum += Math.abs(groundTruth[i] - candidate[i]);
  return sum / size;
}
const original = luma(full, reference.summary.pictures), output = luma(current, b.summary.pictures);
const gaps = [];
let picture = 0;
for (const [i, group] of b.groups.entries()) {
  const index = Math.round(group.pts * 60) - 10;
  assert.equal(reference.groups[index].pts, group.pts);
  if (group.reset) assert.ok(a.groups[i].reset);
  else {
    if (a.groups[i].reset) {
      assert.equal(Math.round((group.pts - b.groups[i-1].pts) * 60), 2);
      const missing = original(2 * (index - 1));
      gaps.push({ index, hold: error(missing, original(2 * (index - 2))), mid: error(missing, output(picture)) });
    }
    picture++;
  }
  assert.ok(output(picture++).equals(original(2 * index)), 'Changed source picture ' + index);
}
assert.equal(picture, b.summary.pictures);
assert.equal(gaps.length, picture - a.summary.pictures);
assert.ok(gaps.length);
const mean = key => gaps.reduce((sum, row) => sum + row[key], 0) / gaps.length;
console.log({ originals: b.groups.length, extra: gaps.length, improved: gaps.filter(row => row.mid < row.hold).length,
  holdMae: mean('hold'), midMae: mean('mid') });
