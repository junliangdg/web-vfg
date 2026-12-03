import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const [dir] = process.argv.slice(2);
assert.ok(dir, 'Usage: node tools/analyze-frame-echo.mjs <traced-video-report-dir>');
const read = async name => JSON.parse(await readFile(join(dir, name), 'utf8'));
const [run, netlog] = await Promise.all([read('report.json'), read('chrome-netlog.json')]);
assert.ok(run.mode === 'video' && !run.messageBytes && run.host.frames.length, 'Trace a video run using one output message per frame');
const { logEventTypes: types, timeTickOffset } = netlog.constants;
const streams = new Map();
for (const event of netlog.events) {
  const events = streams.get(event.source.id) ?? [];
  if (!events.length) streams.set(event.source.id, events);
  events.push(event);
}
const eventsOf = (id, type) => streams.get(id)?.filter(event => event.type === types[type]) ?? [];
const epoch = event => Number(event.time) + Number(timeTickOffset);

function messagesFor(port, sent) {
  const request = netlog.events.find(event => event.type === types.URL_REQUEST_START_JOB &&
    event.params?.url?.startsWith(`ws://127.0.0.1:${port}/`));
  assert.ok(request, `Missing Chrome socket for port ${port}`);
  const job = eventsOf(request.source.id, 'HTTP_STREAM_REQUEST_BOUND_TO_JOB')[0].params.source_dependency.id;
  const socket = eventsOf(job, 'SOCKET_POOL_BOUND_TO_SOCKET')[0].params.source_dependency.id;
  const headers = eventsOf(request.source.id, sent ? 'WEBSOCKET_SENT_FRAME_HEADER' : 'WEBSOCKET_RECV_FRAME_HEADER');
  const chunks = eventsOf(socket, sent ? 'SOCKET_BYTES_SENT' : 'SOCKET_BYTES_RECEIVED').slice(1);
  let cursor = 0, remaining = chunks[0]?.params.byte_count, pending;
  const messages = [];
  for (const header of headers) {
    const { opcode, final, payload_length: bytes } = header.params;
    let wire = bytes + (sent ? 4 : 0) + (bytes < 126 ? 2 : bytes <= 65535 ? 4 : 10);
    const firstAt = chunks[cursor] && epoch(chunks[cursor]);
    let lastAt, largestGap = 0;
    while (wire && remaining > 0) {
      const size = Math.min(wire, remaining);
      const at = epoch(chunks[cursor]);
      if (lastAt !== undefined) largestGap = Math.max(largestGap, at - lastAt);
      lastAt = at;
      wire -= size;
      remaining -= size;
      if (!remaining) remaining = chunks[++cursor]?.params.byte_count;
    }
    if (wire) break;
    if (opcode === 2) pending = { bytes: 0, firstAt, largestGap: 0 };
    if ((opcode !== 0 && opcode !== 2) || !pending) continue;
    pending.bytes += bytes;
    pending.largestGap = Math.max(pending.largestGap, largestGap, pending.lastAt === undefined ? 0 : firstAt - pending.lastAt);
    pending.lastAt = lastAt;
    if (final) {
      messages.push(pending);
      pending = undefined;
    }
  }
  return messages;
}

const uploads = messagesFor(run.ports.port, true), outputs = messagesFor(run.ports.outputPort, false);
const browser = new Map(run.result.receives.map(row => [Math.round(row.pts * 1000), row]));
const rows = [];
for (const [index, frame] of run.host.frames.entries()) {
  const [pts, armed, firstRead, read, write, done, bytes] = frame;
  if (pts < run.summary.mediaStart - .00001 || pts >= run.summary.mediaEnd - .00001) continue;
  const up = uploads[index], down = outputs[index], page = browser.get(Math.round(pts * 1e6));
  if (up?.bytes !== bytes || down?.bytes !== bytes || !page) continue;
  if (up.firstAt < page.sentAt - 5 || up.lastAt > read + 5 || down.firstAt < write - 5 || down.lastAt > page.receivedAt + 5) continue;
  rows.push({ pts, readArmedAfterSend: Math.max(0, armed - page.sentAt), sendToFirstSocketWrite: up.firstAt - page.sentAt,
    uploadSocketSpan: up.lastAt - up.firstAt, uploadLargestSocketGap: up.largestGap,
    firstSocketWriteToHost: firstRead - up.firstAt, lastSocketWriteToHost: read - up.lastAt,
    hostQueue: write - read, hostWrite: done - write, hostWriteToFirstChromeSocketRead: down.firstAt - write,
    downloadSocketSpan: down.lastAt - down.firstAt, downloadLargestSocketGap: down.largestGap,
    lastChromeSocketReadToMessage: page.receivedAt - down.lastAt });
}
assert.ok(rows.length > 10, 'Could not align Chrome and Host frame timings');
const summary = Object.fromEntries(Object.keys(rows[0]).slice(1).map(key => {
  const sorted = rows.map(row => row[key]).sort((a, b) => a - b);
  const at = quantile => +sorted[Math.ceil(sorted.length * quantile) - 1].toFixed(2);
  return [key, { p50: at(.5), p95: at(.95), p99: at(.99) }];
}));
console.log(JSON.stringify({ uploads: uploads.length, downloads: outputs.length, matched: rows.length, summary, rows }, null, 2));
