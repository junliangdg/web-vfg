import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { nativeFixture } from './native-host-fixture.mjs';

const hostFile = process.argv[2] && resolve(process.argv[2]);
const origin = 'http://127.0.0.1:18819';
const exitLimitMs = 2000;

async function checkShutdown(name, endpoints) {
  const { host, closed, rpc } = await nativeFixture({}, hostFile);
  const sockets = [];
  const socketClosures = [];
  let killTimer;
  try {
    const status = await rpc('status');
    assert.equal(status.state, 'idle');
    for (const endpoint of endpoints) {
      const probe = await rpc('permission', { origin, endpoint });
      assert.ok(probe.ticket && probe.proof && probe.probePort);
      const socket = createConnection(probe.probePort, '127.0.0.1');
      sockets.push(socket);
      socketClosures.push(new Promise(resolveClose => socket.once('close', resolveClose)));
      // Closing a pending request can produce a TCP reset. Connect errors still fail the test.
      socket.on('error', () => {});
      socket.resume();
      await once(socket, 'connect', { signal: AbortSignal.timeout(2000) });
      socket.write('HEAD /permission HTTP/1.1\r\nHost: 127.0.0.1\r\n');

      // A later connection to the same listener proves it has continued accepting connections.
      const reply = await fetch('http://127.0.0.1:' + probe.probePort + '/permission?ticket=' + probe.ticket, {
        method: 'HEAD', headers: { Origin: origin }, signal: AbortSignal.timeout(2000),
      });
      assert.equal(reply.status, 204);
      assert.equal(reply.headers.get('X-Web-VFG-Probe'), probe.proof);
      assert.ok(!socket.destroyed, 'The incomplete request must remain open until shutdown');
    }

    killTimer = setTimeout(() => host.kill(), 7000);
    const start = performance.now();
    host.stdin.end();
    const [code, signal] = await closed;
    const elapsedMs = performance.now() - start;
    await Promise.all(socketClosures);
    console.log(name, elapsedMs.toFixed(1), 'ms, exit', code ?? signal);
    assert.equal(code, 0, name + ': Host must exit normally');
    return elapsedMs;
  } finally {
    clearTimeout(killTimer);
    for (const socket of sockets) socket.destroy();
    if (host.exitCode === null && host.signalCode === null) host.kill();
    await closed;
  }
}

const cases = [
  ['idle', []],
  ['pending upload', ['upload']],
  ['pending output', ['output']],
  ['pending upload and output', ['upload', 'output']],
];
const slow = [];
for (const [name, endpoints] of cases) {
  if (await checkShutdown(name, endpoints) >= exitLimitMs) slow.push(name);
}
assert.equal(slow.length, 0, 'Host shutdown took at least ' + exitLimitMs + ' ms: ' + slow.join(', '));
