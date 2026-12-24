import assert from 'node:assert/strict';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
export async function checkBars(dir, unified, integrated) {
  const checks = JSON.parse(await readFile(join(dir, 'colors.json')));
  if (unified) {
    assert.deepEqual(checks.map(c => c.label), ['limited','full.mp4','sd.mp4','odd.webm','even.webm','pal.mp4','mse']);
    assert.ok(checks.every(c => c.track));
    assert.ok(['NV12', 'I420'].includes(checks[4].original.format));
  }
  assert.deepEqual(checks.map(c => c.flags), unified ? [2, 66, 0, 0, checks[4].original.format === 'NV12' ? 2 : 8, 0, 2] : integrated ? [2, 66, 162, 0, 2] : [2, 66, 0, 0, 2]);
  assert.deepEqual(checks.map(c => c.original.space.matrix), ['bt709', 'bt709', 'smpte170m', 'bt709',
    ...(unified ? ['bt709','bt470bg'] : []), 'bt709']);
  assert.deepEqual(checks.map(c => c.original.space.fullRange), checks.map(c => c.label === 'full.mp4'));
  assert.ok(checks.every((c, i) => !i || c.generation > checks[i-1].generation));
  for (const c of checks) {
    assert.ok(c.visible && c.controls && !c.muted && c.audio > 0 && c.anchors >= 16 && c.mids >= 16 && !c.sizeMismatch, c.label);
    assert.ok(c.anchors + c.mids === 48 && !c.mismatched && c.levelError <= 3, c.label + ' source or timestamp error');
    assert.equal(c.output, c.track ? 'hevc-midpoint-v1' : 'hevc-lossless');
    // For unchanged MSE measure the two encoded pictures against each other.
    // Keep any preexisting source-to-encoded colour differences in the report.
    if (unified && c.original.format === 'I420' && c.label.endsWith('.webm')) {
      const { checkPlanarBars } = await import('./planar-reference.mjs');
      const reference = checkPlanarBars(c);
      await writeFile(join(dir, c.label + '-reference.json'), JSON.stringify(reference));
    } else if (c.track) assert.ok(c.originalError <= 3 && c.alternatingError <= 3 && c.gpuError <= 3, c.label + ' source RGB error');
    assert.ok(c.pairError <= 3 && c.alternatePairError <= 3, c.label + ' RGB error');
  }
}
