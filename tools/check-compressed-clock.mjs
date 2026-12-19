import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CompressedClock } from './compressed-clock.mjs';

const [dir, traceRoot = 'build'] = process.argv.slice(2);
assert.ok(dir, 'Pass the local decoder report directory');
for (const fps of [30, 60]) {
  const { rows, seeks } = JSON.parse(await readFile(join(dir, fps + '.json'), 'utf8'));
  const { runs } = JSON.parse(await readFile(join(traceRoot, 'delivery' + fps, 'strict.json'), 'utf8'));
  const clock = new CompressedClock(fps);
  for (const { rows: { source, tasks } } of runs.filter(run => run.busy && run.mode === 'visible')) {
    const epoch = clock.invalidate();
    const base = Math.min(...source.map(r => r.at - r.pts * 1000));
    let count = 0, during = 0, next = 0;
    for (const row of rows.filter(r => r.pts >= 1 && r.pts < 5)) {
      const pts = row.pts * 1000;
      const at = pts - clock.lead;
      // Ideal 1x playback. A heartbeat can only arrive when the recorded page is available.
      while (next < source.length && source[next].at - base <= at) {
        const wall = source[next++].at - base;
        assert.ok(clock.update(epoch, wall, wall, 7000));
      }
      const work = clock.take(epoch, at, pts);
      assert.ok(work && clock.current(work, at));
      assert.equal(work.reset, count === 0);
      count++;
      if (tasks.some(([start, ms]) => base + at >= start && base + at < start + ms)) during++;
    }
    assert.equal(count, 4 * fps);
    console.log({ fps, count, during });
  }
  let old;
  for (const { target, first } of seeks) {
    const epoch = clock.invalidate();
    assert.ok(clock.update(epoch, 0, 1000 * target, 1000 * target + 500));
    if (old) {
      assert.ok(!clock.current(old, 0));
      assert.ok(!clock.update(old.epoch, 1, 4000, 7000));
      assert.ok(!clock.take(old.epoch, 1, old.pts));
    }
    assert.ok(!clock.take(epoch, 0, 1000 * first - clock.period));
    old = clock.take(epoch, 0, 1000 * first);
    assert.ok(old.reset);
    assert.ok(!clock.take(epoch, 0, old.pts));
    assert.ok(!clock.take(epoch, 0, 1000 * target + 76));
  }
  clock.invalidate(); // paused, reconfigured or disconnected
  assert.ok(!clock.current(old, 0));
  assert.ok(!clock.take(clock.epoch, 0, 0));
  clock.update(clock.epoch, 0, 0, 500);
  assert.ok(!clock.take(clock.epoch, 121, 121));
  assert.ok(!clock.anchor);
  clock.update(clock.epoch, 0, 0, 500);
  const delayed = clock.take(clock.epoch, 0, 50);
  assert.ok(!clock.current(delayed, 121));
  assert.ok(!clock.anchor);
  clock.update(clock.epoch, 0, 0, 500);
  const removed = clock.take(clock.epoch, 0, 70);
  clock.update(clock.epoch, 1, 1, 60);
  assert.ok(!clock.current(removed, 1));
  clock.invalidate();
  clock.update(clock.epoch, 0, 0, 500);
  assert.ok(!clock.update(clock.epoch, 75, 0, 500)); // stalled media clock
  assert.ok(!clock.anchor);
  clock.update(clock.epoch, 0, 0, 50);
  assert.ok(!clock.take(clock.epoch, 0, 50)); // missing next fragment
  assert.ok(!clock.take(clock.epoch, 50, 60));
  assert.ok(!clock.anchor);
}
