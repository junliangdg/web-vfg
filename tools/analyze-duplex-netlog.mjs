import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const [dir] = process.argv.slice(2);
assert.ok(dir, 'Usage: node tools/analyze-duplex-netlog.mjs <report-dir>');
const read = async file => JSON.parse(await readFile(join(dir, file), 'utf8'));
const [run, log] = await Promise.all([read('run.json'), read('chrome-netlog.json')]);
const { logEventTypes: types, timeTickOffset } = log.constants;
const bySource = new Map();
for (const event of log.events) {
  const events = bySource.get(event.source.id) ?? [];
  if (!events.length) bySource.set(event.source.id, events);
  events.push(event);
}
const eventsOf = (id, type) => bySource.get(id).filter(event => event.type === types[type]);
const requestFor = path => log.events.find(event => event.type === types.URL_REQUEST_START_JOB &&
  URL.parse(event.params?.url)?.pathname === path && event.params.url.startsWith('ws://127.0.0.1:'));

function socketMessages(path, sent) {
  const request = requestFor(path)?.source.id;
  assert.ok(request, `Missing WebSocket ${path}`);
  const job = eventsOf(request, 'HTTP_STREAM_REQUEST_BOUND_TO_JOB')[0].params.source_dependency.id;
  const socket = eventsOf(job, 'SOCKET_POOL_BOUND_TO_SOCKET')[0].params.source_dependency.id;
  const chunks = eventsOf(socket, sent ? 'SOCKET_BYTES_SENT' : 'SOCKET_BYTES_RECEIVED').slice(1);
  const headers = eventsOf(request, sent ? 'WEBSOCKET_SENT_FRAME_HEADER' : 'WEBSOCKET_RECV_FRAME_HEADER');
  let index = 0, remaining = chunks[0]?.params.byte_count, message;
  const messages = [];
  for (const { time, params } of headers) {
    const { opcode, final, payload_length: bytes } = params;
    let wire = bytes + (sent ? 4 : 0) + (bytes < 126 ? 2 : bytes <= 65535 ? 4 : 10);
    const firstAt = +chunks[index]?.time;
    let lastAt, largestGap = 0;
    while (wire) {
      assert.ok(remaining > 0, `Incomplete ${path} socket byte trace`);
      const consumed = Math.min(wire, remaining);
      const at = +chunks[index].time;
      if (lastAt !== undefined) largestGap = Math.max(largestGap, at - lastAt);
      lastAt = at;
      remaining -= consumed;
      wire -= consumed;
      if (!remaining) remaining = chunks[++index]?.params.byte_count;
    }
    if (opcode === 2) message = { bytes: 0, firstAt, firstHeaderAt: +time, largestGap: 0 };
    if ((opcode !== 0 && opcode !== 2) || !message) continue;
    message.bytes += bytes;
    message.largestGap = Math.max(message.largestGap, largestGap, message.lastAt === undefined ? 0 : firstAt - message.lastAt);
    message.lastAt = lastAt;
    if (final) {
      messages.push(message);
      message = undefined;
    }
  }
  return messages;
}

const profile = run.finish.report.profile;
const [from, to] = run.sourceWindow;
const packets = profile.transport.filter(packet => packet.pts >= from * 1000 && packet.pts < to * 1000);
const writes = new Map(profile.serverSends.map(row => [row[0], row]));
const tick = pageMs => pageMs + run.pageTimeOrigin - Number(timeTickOffset);
function match(messages, bytes, earliest, latest, check) {
  const candidates = messages.filter(message => message.bytes === bytes && message.firstAt >= earliest - 4 && message.lastAt <= latest + 4 && check(message));
  return candidates.length === 1 ? candidates[0] : undefined;
}
const uploads = socketMessages('/frames', true);
const downloads = socketMessages('/output', false);
assert.ok(packets.length && uploads.length && downloads.length, 'Missing media packets or TCP messages');
const rows = packets.map(packet => {
  const send = tick(packet.uploadSocketAt);
  const host = tick(packet.hostReceivedAt);
  const start = tick(packet.hostSendAt);
  const worker = tick(packet.receiveSocketAt);
  const writeDone = writes.get(packet.packetId)?.[10]?.writeDoneEpoch - Number(timeTickOffset);
  const upload = match(uploads, packet.inputPayloadBytes + 12, send, host, message => message.lastAt >= host - 15);
  const download = match(downloads, packet.payloadBytes + 32, start, worker, message => message.firstAt <= start + 100);
  return { ptsMs: packet.pts, socketToHostMs: packet.socketToBackendMs,
    hostSendQueueMs: writes.get(packet.packetId)?.[10]?.hostSendQueueMs,
    hostWriteMs: writes.get(packet.packetId)?.[1],
    uploadJsToLastTcpWriteMs: upload && upload.lastAt - send,
    uploadLastTcpWriteToHostMs: upload && host - upload.lastAt,
    uploadLargestTcpWriteGapMs: upload?.largestGap,
    downlinkStartToFirstTcpReadMs: download && download.firstAt - start,
    downlinkTcpReadSpanMs: download && download.lastAt - download.firstAt,
    downlinkLargestTcpReadGapMs: download?.largestGap,
    downlinkWriteDoneToLastTcpReadMs: download && download.lastAt - writeDone,
    downlinkLastTcpReadToWorkerMs: download && worker - download.lastAt,
    downlinkWorkerToPageMs: packet.returnPortMs };
});
assert.ok(rows.some(row => Number.isFinite(row.uploadJsToLastTcpWriteMs)), 'Could not align the uplink TCP trace');
assert.ok(rows.some(row => Number.isFinite(row.downlinkTcpReadSpanMs)), 'Could not align the downlink TCP trace');
const summary = Object.fromEntries(Object.keys(rows[0]).slice(1).map(key => {
  const values = rows.map(row => row[key]).filter(Number.isFinite).sort((a, b) => a - b);
  const at = percentile => values.length ? +values[Math.ceil(values.length * percentile) - 1].toFixed(3) : null;
  return [key, { samples: values.length, p50: at(.5), p95: at(.95), p99: at(.99), max: at(1) }];
}));
console.log(JSON.stringify({ packets: packets.length, summary, rows }, null, 2));
