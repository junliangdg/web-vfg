// Both the callback timestamp plus dispatch delay and the task start are
// relative to the document's performance.timeOrigin. Count each gap once.
export function sourceCallbackGaps(source, tasks) {
  const gaps = [];
  for (let i = 1; i < source.length; i++) {
    const prev = source[i - 1], row = source[i];
    if (prev.generation !== row.generation || prev.epoch !== row.epoch ||
        !Number.isFinite(prev.presented) || !Number.isFinite(row.presented)) continue;
    const gap = row.presented - prev.presented - 1;
    if (gap <= 0) continue;
    const from = prev.at + prev.dispatchMs, until = row.at + row.dispatchMs;
    const timed = Number.isFinite(from) && Number.isFinite(until) && until >= from;
    gaps.push({ generation: row.generation, epoch: row.epoch, pts: row.pts, missed: gap,
      entryGapMs: timed ? until - from : null, previousSyncMs: prev.syncMs, dispatchMs: row.dispatchMs,
      longTasks: tasks && timed ? tasks.filter(([at, duration]) => at < until && at + duration > from).length : null });
  }
  return gaps;
}

export function sourceTaskOverlap(source, tasks, gaps = sourceCallbackGaps(source, tasks)) {
  if (!tasks || gaps.some(row => row.longTasks === null)) return;
  const overlapping = gaps.filter(row => row.longTasks > 0);
  const total = rows => rows.reduce((sum, row) => sum + row.missed, 0);
  return { gaps: gaps.length, misses: total(gaps), overlappingGaps: overlapping.length, overlappingMisses: total(overlapping) };
}
