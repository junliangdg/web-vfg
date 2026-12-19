// Both the callback timestamp plus dispatch delay and the task start are
// relative to the document's performance.timeOrigin. Count each gap once.
export function sourceTaskOverlap(source, tasks) {
  if (!tasks) return;
  let gaps = 0, misses = 0, overlappingGaps = 0, overlappingMisses = 0;
  for (let i = 1; i < source.length; i++) {
    const prev = source[i - 1], row = source[i];
    if (prev.generation !== row.generation || prev.epoch !== row.epoch ||
        !Number.isFinite(prev.presented) || !Number.isFinite(row.presented)) continue;
    const gap = row.presented - prev.presented - 1;
    if (gap <= 0) continue;
    const from = prev.at + prev.dispatchMs, until = row.at + row.dispatchMs;
    gaps++;
    misses += gap;
    if (tasks.some(([at, duration]) => at < until && at + duration > from)) {
      overlappingGaps++;
      overlappingMisses += gap;
    }
  }
  return { gaps, misses, overlappingGaps, overlappingMisses };
}
