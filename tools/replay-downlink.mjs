// Offline receiver. Transfer ownership of complete messages and timestamp before notifying the sender.
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import { socket } from './native-host-fixture.mjs';

const { port, ticket, tcpModule, largeWindow } = workerData;
const tcp = tcpModule && createRequire(import.meta.url)(tcpModule);
const reads = [];
let transport;
if (tcp) channel('undici:client:connected').subscribe(({ socket }) => { transport = socket; });
const down = socket(port, 'output', ticket);
down.onopen = () => parentPort.postMessage({ type: 'open' });
down.onerror = () => { throw new Error('Replay downlink failed'); };
down.onclose = () => parentPort.postMessage({ type: 'close' });
let configured = false;
down.onmessage = ({ data }) => {
  const receivedAt = performance.now();
  const messageAt = Number(process.hrtime.bigint()) / 1e6;
  if (!configured) {
    configured = true;
    if (tcp) {
      assert.ok(transport, 'Missing receiver transport');
      transport.prependListener('data', chunk => {
        reads.push([Number(process.hrtime.bigint()) / 1e6, transport.bytesRead, chunk.length]);
      });
      tcp.start(0, port, largeWindow);
    }
    parentPort.postMessage({ type: 'configured', data, bytesRead: transport?.bytesRead });
    return;
  }
  parentPort.postMessage({ type: 'message', data, receivedAt, messageAt },
    typeof data === 'string' ? [] : [data]);
};
if (tcp) parentPort.once('message', () => {
  const samples = tcp.finish();
  parentPort.postMessage({ type: 'samples', samples, reads });
});
