import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { localChrome } from '../local-readback-chrome.mjs';

async function measure({ url, mode, seconds, smoke }) {
  const root = document.documentElement.dataset;
  const packetSize = 12 + 3840 * 2160 * 3 / 2;
  const stamp = () => performance.timeOrigin + performance.now();
  const sleep = delay => new Promise(resolve => setTimeout(resolve, delay));
  const options = { method: 'POST', credentials: 'omit', redirect: 'error',
    targetAddressSpace: 'loopback', headers: { 'Content-Type': 'application/octet-stream' } };
  const buffers = Array.from({ length: 4 }, () => new Uint8Array(packetSize).fill(0xa5));
  const runs = [];
  const pending = new Map();
  let socket, fault, sequence = 0;
  try {
    if (mode === 'ws') {
      socket = new WebSocket(url.replace(/^http:/, 'ws:'));
      await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = () => reject(Error('WebSocket handshake failed'));
      });
      socket.onmessage = ({ data }) => {
        const reply = JSON.parse(data);
        pending.get(reply.id)?.(reply);
      };
    }
    await fetch(url + '/invalid', { ...options, body: new Uint8Array(12), signal: AbortSignal.timeout(5000) })
      .then(() => { throw Error('Unexpected success for invalid preflight'); }, () => {});

    function submit(row, buffer) {
      new DataView(buffer.buffer).setUint32(0, row.id, true);
      row.started = stamp();
      const finish = response => {
        if (response.id !== row.id) throw Error('Invalid acknowledgment sequence');
        Object.assign(row, response, { ack: stamp() });
      };
      let operation;
      if (socket) {
        operation = new Promise(resolve => { pending.set(row.id, resolve); }).then(finish);
        socket.send(buffer);
      } else {
        const body = mode === 'blob' ? new Blob([buffer], { type: 'application/octet-stream' }) : buffer;
        operation = fetch(url, { ...options, body, signal: AbortSignal.timeout(5000) }).then(response => {
          row.headersAt = stamp();
          if (mode === 'post204' && response.status === 204) return JSON.parse(response.headers.get('X-Upload-Ack'));
          if (response.status !== 200) throw Error(`POST status ${response.status}`);
          return response.json();
        }).then(finish);
      }
      row.returned = stamp();
      return operation.finally(() => { pending.delete(row.id); buffers.push(buffer); });
    }

    for (let warmup = 0; warmup < 20; warmup++) {
      const row = { id: sequence++ };
      await Promise.race([submit(row, buffers.pop()), sleep(5000).then(() => { throw Error('Warmup timeout'); })]);
    }
    const scenarios = smoke ? [[60, 4, true]] : [[30, 4, false], [30, 4, true], [60, 4, false], [60, 4, true], [60, 1, true]];
    for (const [fps, credits, busy] of scenarios) {
      const rows = [], active = new Set();
      const target = fps * seconds;
      const period = 1000 / fps;
      const start = stamp() + 100;
      let skippedLate = 0, skippedCredit = 0;
      for (let slot = 0; slot < target; slot++) {
        const due = start + slot * period;
        while (stamp() < due) await sleep(Math.max(1, due - stamp()));
        if (fault) throw fault;
        if (stamp() - due >= period) { skippedLate++; continue; }
        if (active.size >= credits) { skippedCredit++; continue; }
        const row = { id: sequence++, slot, due };
        rows.push(row);
        const operation = submit(row, buffers.pop()).catch(error => {
          fault ??= Error(`${mode} ${fps} FPS credits=${credits} busy=${busy} slot=${slot}: ${error.message}`);
        });
        active.add(operation);
        void operation.finally(() => active.delete(operation));
        if (busy && slot % 5 === 0) {
          row.blockStart = stamp();
          while (stamp() - row.blockStart < 18) {}
          row.blockEnd = stamp();
        }
      }
      await Promise.race([Promise.all(active), sleep(6000).then(() => { throw Error('Drain timeout'); })]);
      if (fault) throw fault;
      runs.push({ mode, fps, credits, busy, target, skippedLate, skippedCredit, rows });
      await sleep(180);
    }
    root.result = JSON.stringify({ done: true, runs });
  } finally {
    socket?.close();
  }
}

function percentiles(values) {
  const sorted = values.toSorted((left, right) => left - right);
  return [0.50, 0.95, 0.99].map(value => +(sorted[Math.ceil(value * sorted.length) - 1] ?? 0).toFixed(2));
}

function report({ rows, ...run }) {
  const blocked = rows.filter(row => row.blockEnd);
  const hostOrder = rows.toSorted((left, right) => left.last - right.last);
  const overtook = hostOrder.filter((row, index) => index && row.id < hostOrder[index - 1].id).length;
  console.log(JSON.stringify({ ...run, received: rows.length, overtook, connections: new Set(rows.map(row => row.connection)).size,
    preflights: rows.at(-1)?.preflights, submit: percentiles(rows.map(row => row.returned - row.started)),
    host: percentiles(rows.map(row => row.last - row.started)), gap: percentiles(rows.map(row => row.maxGap)),
    ack: percentiles(rows.map(row => row.ack - row.started)), blocked: blocked.length,
    ...(run.mode !== 'ws' && { hostToHeaders: percentiles(rows.map(row => row.headersAt - row.last)),
      headersToAck: percentiles(rows.map(row => row.ack - row.headersAt)) }),
    finishedWhileBlocked: blocked.filter(row => row.last > row.blockStart + 1 && row.last < row.blockEnd - 1).length,
    blockedHost: percentiles(blocked.map(row => row.last - row.started)) }));
}

const [receiver, folder, secondsArg = '6', modeArg = 'abba', bodyMode = 'post'] = process.argv.slice(2);
const seconds = Number(secondsArg);
assert.ok(receiver && folder && Number.isInteger(seconds) && seconds > 0 && ['abba', 'baab', 'smoke'].includes(modeArg) &&
  ['post', 'blob', 'post204'].includes(bodyMode),
  'Usage: node tools/post-uplink-study/measure.mjs <receiver.exe> <new-result-dir> [seconds] [abba|baab|smoke] [post|blob|post204]');
const smoke = modeArg === 'smoke';
const order = modeArg === 'baab' ? [bodyMode, 'ws', 'ws', bodyMode] : smoke ? ['ws', bodyMode] : ['ws', bodyMode, bodyMode, 'ws'];
const path = '/upload/' + randomUUID() + (bodyMode === 'post204' ? '/header-ack' : '');
const csp = "default-src 'none'; worker-src 'none'; frame-src 'none'; connect-src 'none'";
let host, url;
try {
  await localChrome({ file: fileURLToPath(import.meta.url), folder, config: { seconds }, modes: order,
    async setup({ extension, origin }) {
      host = spawn(receiver, [origin, path], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
      const lines = createInterface({ input: host.stdout });
      const [port] = await once(lines, 'line');
      assert.match(port, /^\d+$/);
      url = `http://127.0.0.1:${port}${path}`;
      for (const [testOrigin, testPath] of [[origin, url + '/invalid'], ['http://127.0.0.1:1', url]]) {
        const response = await fetch(testPath, { method: 'OPTIONS', headers: { Origin: testOrigin,
          'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
        assert.equal(response.status, 403);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
        await response.arrayBuffer();
      }
      await writeFile(`${extension}/manifest.json`, JSON.stringify({ manifest_version: 3, name: 'Local upload study',
        version: '1.0', content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['content.js'], world: 'ISOLATED' }] }));
      await writeFile(`${extension}/content.js`, `globalThis.measureUpload = ${measure.toString()};`);
    },
    serve(request, response) {
      response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': csp });
      response.end('<!doctype html><title>Local upload study</title>');
      return true;
    },
    async onPage({ index, call }) {
      await call(`function(config) { void measureUpload(config).catch(error => {
        document.documentElement.dataset.failure = String(error.stack || error);
      }); }`, { url, mode: order[index], seconds, smoke });
    },
    onRun: report,
  });
} finally {
  host?.kill();
}
