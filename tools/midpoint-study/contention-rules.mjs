// Imported by both the trace replay and the isolated page generator.
export function protectTail(bytes, elapsed) {
  if (bytes < 128*1024 || bytes >= 1024*1024 || elapsed < 8 || elapsed >= 16) return 0;
  return Math.min(16-elapsed,bytes < 512*1024 ? 1 : 2);
}

export function selectiveYield({pending,held,sinceComplete,lastCopy,decoding}) {
  return pending && held <= 6 && sinceComplete >= 16 && (lastCopy <= 17 || decoding > 0) ? 8 : 0;
}
