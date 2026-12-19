// Node-only replay. Use image ids, including the partial gaps at both boundaries.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sourceTaskOverlap } from './source-task-overlap.mjs';

function replay({ fps, start, seconds }, run) {
  const { source, track, tasks, longTasks } = run.rows;
  const first = fps * start, end = first + fps * seconds;
  const inside = row => row.id >= first && row.id < end;
  const video = new Set(source.filter(inside).map(row => row.id));
  const frames = track.filter(inside);
  const ids = new Set(frames.map(row => row.id));
  assert.equal(video.size, run.uniqueVideo);
  assert.equal(ids.size, run.uniqueTrack);
  assert.ok(source[0].expected < first && source.at(-1).expected >= end);
  const during = frames.filter(row => tasks.some(([at, ms]) => at <= row.at && row.at < at + ms)).length;
  assert.equal(during, run.readDuring);
  let missed = 0, overlaps = 0, injected = 0, maxGap = 0;
  for (let i = 1; i < source.length; ++i) {
    const prev = source[i - 1], row = source[i];
    const gap = Math.min(end, row.expected) - Math.max(first, prev.expected + 1);
    if (gap <= 0) continue;
    const overlap = ([at, ms]) => prev.at < at + ms && row.at > at;
    missed += gap;
    maxGap = Math.max(maxGap, gap);
    if (longTasks.some(overlap)) overlaps += gap;
    if (tasks.some(overlap)) injected += gap;
  }
  const { misses: skipped, overlappingMisses: matched } = sourceTaskOverlap(source
    .filter(row => row.expected >= first && row.expected < end)
    .map(row => ({ presented: row.ordinal, at: row.now, dispatchMs: row.at - row.now })), longTasks);
  const mismatches = source.filter(row => row.expected !== row.id).length;
  if (!mismatches) assert.equal(missed + video.size, end - first);
  // Align the first track sample, then compare elapsed track time against actual image distance.
  const errors = frames.map(r => Math.abs(r.stamp - track[0].stamp - (r.id - track[0].id) * 1000 / fps)).sort((a,b) => a-b);
  const reversed = frames.filter((r,i) => i && r.id < frames[i-1].id).length;
  return { mode: run.mode, busy: run.busy, callbacks: run.callbacks, dropped: run.dropped,
    mismatches, missed, overlaps, injected, maxGap, skipped, matched, track: ids.size, repeats: frames.length - ids.size,
    reversed, extra: [...ids].filter(id => !video.has(id)).length, during,
    errorP95: errors.length ? +errors[Math.ceil(errors.length * .95) - 1].toFixed(2) : null };
}

assert.ok(process.argv.length > 2, 'Pass one or more source delivery JSON reports');
for (const file of process.argv.slice(2)) {
  const { config, runs, done } = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(done && runs.length && config.fps);
  console.log(file);
  console.table(runs.map(run => replay(config, run)));
}
