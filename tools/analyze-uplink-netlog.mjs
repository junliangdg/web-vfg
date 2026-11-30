import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const [dir] = process.argv.slice(2);
assert.ok(dir, 'Usage: node tools/analyze-uplink-netlog.mjs <report-dir>');
const read = async file => JSON.parse(await readFile(join(dir, file), 'utf8'));
const [run, log] = await Promise.all([read('run.json'), read('chrome-netlog.json')]);
const { logEventTypes: events, timeTickOffset } = log.constants;
const eventsOf = (source, type) => log.events.filter(event => event.source.id === source && event.type === events[type]);
const requests = log.events.filter(({ type, params }) => type === events.URL_REQUEST_START_JOB &&
  /^ws:\/\/127\.0\.0\.1:\d+\/frames\?/.test(params?.url ?? ''));
assert.equal(requests.length, 1, 'Expected one frame WebSocket request');
const request = requests[0].source.id;
const job = eventsOf(request, 'HTTP_STREAM_REQUEST_BOUND_TO_JOB')[0].params.source_dependency.id;
const socket = eventsOf(job, 'SOCKET_POOL_BOUND_TO_SOCKET')[0].params.source_dependency.id;
assert.ok(eventsOf(socket, 'TCP_CONNECT').some(row => row.params?.remote_address?.startsWith('127.0.0.1:')));
const headers = eventsOf(request, 'WEBSOCKET_SENT_FRAME_HEADER');
const writes = eventsOf(socket, 'SOCKET_BYTES_SENT');
assert.ok(writes.shift()?.params.byte_count > 0, 'Missing HTTP upgrade write');
const messages = [];
let message, writeIndex = 0, writeRemainder = writes[0]?.params.byte_count;
for (const { time, params } of headers) {
  const { opcode, final, payload_length: bytes } = params;
  let wireBytes = bytes + (bytes < 126 ? 6 : bytes <= 65535 ? 8 : 14);
  let writtenAt;
  while (wireBytes) {
    assert.ok(writeRemainder > 0, 'Incomplete socket write trace');
    const count = Math.min(wireBytes, writeRemainder);
    writtenAt = +writes[writeIndex].time;
    wireBytes -= count;
    writeRemainder -= count;
    if (!writeRemainder) writeRemainder = writes[++writeIndex]?.params.byte_count;
  }
  if (opcode === 2) {
    assert.ok(!message);
    message = { bytes: 0, fragments: [] };
  }
  if (opcode !== 0 && opcode !== 2) continue;
  assert.ok(message, 'Missing opening binary fragment');
  message.bytes += bytes;
  message.fragments.push({ end: message.bytes, headerAt: +time, writtenAt });
  if (final) {
    messages.push(message);
    message = undefined;
  }
}
assert.ok(messages.length && writeIndex === writes.length);

const profile = run.finish.report.profile;
const [from, until] = run.sourceWindow;
const trace = new Map(profile.serverSends.map(row => [row[0], row[9]]));
const ingress = new Map(profile.ingress.map(([pts, received]) => [Math.round(pts * 1e6), received]));
const packets = profile.transport.filter(row => row.first && row.pts >= from * 1000 && row.pts < until * 1000).map(packet => {
  const read = trace.get(packet.packetId);
  assert.ok(read?.gaps && Number.isInteger(packet.sourceId), `Missing Host read trace at ${packet.pts} ms`);
  const hostDone = ingress.get(Math.round(packet.pts * 1000)) - Number(timeTickOffset);
  assert.ok(Number.isFinite(hostDone));
  return { packet, read, hostDone, jsSend: hostDone - packet.socketToBackendMs };
});
assert.ok(packets.length, 'No uploaded frames in the fixed media window');
const firstId = packets[0].packet.sourceId;
const matches = messages.map((_, index) => index).filter(index => packets.every(({ packet, hostDone, jsSend }) => {
  const candidate = messages[index + packet.sourceId - firstId];
  return candidate?.bytes === packet.inputPayloadBytes + 12 && candidate.fragments[0].headerAt >= jsSend - 2 &&
    candidate.fragments.at(-1).writtenAt <= hostDone + 2;
}));
assert.equal(matches.length, 1, 'Could not uniquely align the ordered WebSocket messages');
const rows = packets.map(({ packet, read, hostDone, jsSend }) => {
  const index = matches[0] + packet.sourceId - firstId;
  const { fragments } = messages[index];
  const last = fragments.at(-1);
  const firstRead = hostDone - read.readSpanMs;
  const gaps = read.gaps.map(([end, duration, before, after]) => {
    const next = fragments.find(fragment => fragment.end > before);
    const last = fragments.find(fragment => fragment.end >= after);
    const hostStart = firstRead + end - duration;
    const hostEnd = firstRead + end;
    return { duration, before, after, hostStart, hostEnd, nextFragment: fragments.indexOf(next),
      nextHeaderMs: next.headerAt - hostStart, nextWriteMs: next.writtenAt - hostStart,
      writeToReadMs: hostEnd - last.writtenAt };
  });
  return { pts: packet.pts, messageIndex: index, jsSend, hostDone, captureToHostMs: packet.captureToBackendMs, socketToHostMs: packet.socketToBackendMs,
    hostArmedBeforeSend: read.armedBeforeLastMs >= packet.socketToBackendMs,
    jsToLastWriteMs: last.writtenAt - jsSend, lastWriteToHostMs: hostDone - last.writtenAt,
    fragmentHeaders: fragments.map(({ end, headerAt }) => [end, headerAt]),
    largestWriteGapMs: Math.max(0, ...fragments.slice(1).map((fragment, index) => fragment.writtenAt - fragments[index].writtenAt)), gaps };
});
const tail = values => {
  const sorted = values.toSorted((first, second) => first - second);
  return Object.fromEntries([['p50', .5], ['p95', .95], ['p99', .99], ['max', 1]]
    .map(([name, fraction]) => [name, +sorted[Math.ceil(sorted.length * fraction) - 1]?.toFixed(3)]));
};
const gaps = rows.flatMap(row => row.gaps.filter(gap => gap.duration >= 5));
const delayedSupply = gaps.filter(gap => gap.nextHeaderMs >= gap.duration - 2 && Math.abs(gap.writeToReadMs) <= 2);
const stableSupply = gaps.filter(gap => gap.nextWriteMs <= 2 && gap.writeToReadMs >= gap.duration - 2);
const metrics = Object.fromEntries(['captureToHostMs', 'socketToHostMs', 'jsToLastWriteMs', 'lastWriteToHostMs', 'largestWriteGapMs']
  .map(key => [key, tail(rows.map(row => row[key]))]));
console.log(JSON.stringify({ samples: rows.length, request, socket, metrics, gaps: { thresholdMs: 5, timestampToleranceMs: 2,
  total: gaps.length, lateChromeHeaderAndPromptRead: delayedSupply.length, promptChromeWriteAndLateRead: stableSupply.length,
  ambiguous: gaps.length - delayedSupply.length - stableSupply.length }, rows }, null, 2));
