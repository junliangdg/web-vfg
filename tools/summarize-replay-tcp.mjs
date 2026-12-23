import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const directory = process.argv[2];
assert.ok(directory, 'Usage: node tools/summarize-replay-tcp.mjs REPORT_DIR');
const read = file => readFile(join(directory, file));
const [summary, binary, chunks] = await Promise.all(['summary.json', 'tcp.bin', 'reads.json'].map(read));
const report = JSON.parse(summary), reads = JSON.parse(chunks);
function parseSamples(buffer) {
  assert.equal(buffer.length % 56, 0);
  const rows = [];
  for (let i = 0; i < buffer.length; i += 56) {
    const values = Array.from({ length: 7 }, (_, k) => buffer.readDoubleLE(i + 8 * k));
    const [start, end, bytesIn, available, bytesOut, inFlight, retransmitted] = values;
    rows.push({ start, end, bytesIn, available, bytesOut, inFlight, retransmitted });
  }
  return rows;
}
const samples = parseSamples(binary);
const uploads = report.separateReceiver ? parseSamples(await read('upload.bin')) : samples;
function lowerBound(list, matches) {
  let left = 0, right = list.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (matches(list[mid])) right = mid;
    else left = mid + 1;
  }
  return left;
}
const quantile = (list, p) => list.toSorted((a, b) => a - b)[Math.ceil(list.length * p) - 1];
// With independent event loops this is simultaneous work, not time blocked by send().
function sendOverlapMs(start, end) {
  let duration = 0;
  const first = lowerBound(report.groups, group => group.sendReturned > start);
  for (let i = first; i < report.groups.length && report.groups[i].sendAt < end; i++) {
    const group = report.groups[i];
    duration += Math.min(end, group.sendReturned) - Math.max(start, group.sendAt);
  }
  return duration;
}

const gaps = samples.slice(1).map((sample, index) => sample.end - samples[index].end);
assert.ok(samples.length > 1 && samples[0].end < report.groups[report.warmup].sendAt);
assert.ok(samples.at(-1).end >= report.groups.at(-1).messageAt, 'Incomplete TCP trace');
assert.ok(samples.every((s, i) => !i || s.bytesIn >= samples[i-1].bytesIn));
assert.ok(uploads.every((s, i) => !i || s.bytesOut >= uploads[i-1].bytesOut));
assert.ok(reads.every((r, i) => !i || r[1] - r[2] === reads[i-1][1]), 'Missing Node data callback');
const groups = [];
for (let i = report.warmup; i < report.groups.length; i++) {
  const g = report.groups[i], host = report.hostTrace[i], t = host.socketTiming;
  assert.ok(t && t.first >= g.writeCall && t.admitted <= g.ackAt && t.write <= g.messageAt);
  const upload = uploads[lowerBound(uploads, s => s.bytesOut >= g.uploadEnd)];
  const first = lowerBound(reads, r => r[1] > g.wireStart);
  const last = lowerBound(reads, r => r[1] >= g.wireEnd);
  let empty = 0, pending = 0, longest = 0, sendOverlap = 0;
  let previous = t.write;
  // Count only gaps bracketed by samples on the same side of the read cursor.
  // A transition, an unobserved callback or a sampler gap over 2 ms stays unassigned.
  for (let j = first; j <= last; j++) {
    const [at, end, size] = reads[j];
    const cursor = end - size;
    longest = Math.max(longest, at - previous);
    let k = lowerBound(samples, sample => sample.start >= previous);
    for (; k + 1 < samples.length && samples[k+1].end <= at; k++) {
      const a = samples[k], b = samples[k+1];
      const delta = b.start - a.end;
      if (delta <= 0 || delta > 2) continue;
      if (a.bytesIn === cursor && b.bytesIn === cursor && !a.available && !b.available) empty += delta;
      if (a.bytesIn > cursor && b.bytesIn > cursor) {
        pending += delta;
        sendOverlap += sendOverlapMs(a.end, b.start);
      }
    }
    previous = at;
  }
  const unknown = previous - t.write - empty - pending;
  assert.ok(unknown >= -0.01 && g.messageAt >= previous && upload);
  const sending = report.groups[lowerBound(report.groups, group => group.sendReturned > t.write)];
  // ACKs always run on the sender loop, even with a separate video receiver.
  const ackReturn = g.ackAt - t.admitted;
  const ackSendOverlap = sendOverlapMs(t.admitted, g.ackAt);
  groups.push({ group: i+1, ack: g.ackMs, prepare: g.sendAt - g.preparation,
    sendCall: g.sendReturned - g.sendAt, beforeWrite: g.writeCall - g.sendAt,
    toFirst: t.first - g.writeCall, readSpan: t.received - t.first, maxReadGap: host.read.maxChunkGapMs,
    submitToCallback: g.writeCallback - g.writeCall, submitToTcpOut: upload.end - g.writeCall,
    admission: t.admitted - t.received, sendToAdmission: t.admitted - g.sendAt,
    ackReturn, ackSendOverlap, ackOutsideSend: ackReturn - ackSendOverlap, sendToWrite: t.write - g.sendAt,
    sendRemainingAtWrite: sending && sending.sendAt <= t.write ? sending.sendReturned - t.write : 0,
    reply: g.replyMs, queue: t.write - t.muxed, write: t.done - t.write,
    firstData: reads[first][0] - t.write, lastData: previous - t.write, longest,
    empty, pending, sendOverlap, unknown, parse: g.messageAt - previous,
    rwin: t.rwinMs, cwnd: t.cwndMs, retransmitted: t.retransmitted });
}
const byAck = groups.toSorted((a, b) => a.ack - b.ack);
const byReply = groups.toSorted((a, b) => b.reply - a.reply);
const stats = Object.fromEntries(Object.keys(groups[0]).slice(1).map(key => [key,
  [.5,.95,.99,1].map(p => quantile(groups.map(s => s[key]),p))]));
const firstBacklog = report.hostTrace.findIndex(row => row.hostOutputQueueDepth >= 2) + 1;
const slowAcks = groups.filter(g => g.ack > 33);
const slowReplies = groups.filter(g => g.reply > 40);
const tails = { firstBacklog: firstBacklog || null, ackOver33: slowAcks.length,
  ackOverlapOver10: slowAcks.filter(g => g.ackSendOverlap > 10).length,
  replyOver40: slowReplies.length, replyWriteOver10: slowReplies.filter(g => g.write > 10).length,
  replyWindowOver10: slowReplies.filter(g => g.rwin > 10).length,
  replyAfterBacklog: firstBacklog ? slowReplies.filter(g => g.group > firstBacklog).length : null };
const result = { separateReceiver: Boolean(report.separateReceiver), samples: samples.length, tails,
  periodMs: [.5,.95,.99,1].map(p => quantile(gaps,p)), stats,
  ackP95: byAck[Math.ceil(byAck.length * .95)-1], slowAck: byAck.slice(-5), slowReply: byReply.slice(0,5), groups };
await writeFile(join(directory, 'transport.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ period: result.periodMs, tails, ackP95: result.ackP95, slowReply: byReply[0],
  p95: Object.fromEntries(Object.entries(stats).map(([key, values]) => [key, values[1]])) },
  (_,value) => typeof value === 'number' ? +value.toFixed(3) : value));
