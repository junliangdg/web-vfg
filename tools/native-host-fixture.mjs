import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const origin = 'http://127.0.0.1:18819';

export function socket(port, path, ticket, Socket = WebSocket) {
  const instance = new Socket(`ws://127.0.0.1:${port}/${path}?ticket=${ticket}`, { headers: { Origin: origin } });
  instance.binaryType = 'arraybuffer';
  return instance;
}

export async function nativeFixture(env, hostPath = resolve('build/native-player/Release/webvfg-native-host.exe')) {
  const [, extension] = (await readFile(hostPath.replace(/\.exe$/, '.txt'), 'utf8')).split(/\r?\n/);
  assert.ok(extension?.startsWith('chrome-extension://'), 'Expected the development native host sidecar.');
  const host = spawn(hostPath, [extension + '/'], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ...env } });
  const closed = once(host, 'exit');
  const replies = new Map();
  let buffer = Buffer.alloc(0), id = 0;
  host.stdout.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
      const length = buffer.readUInt32LE();
      const message = JSON.parse(buffer.subarray(4, 4 + length));
      buffer = buffer.subarray(4 + length);
      replies.get(message.requestId)?.(message);
    }
  });
  function rpc(action, fields = {}) {
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      const timer = setTimeout(() => reject(Error(`Native ${action} timed out`)), 5000);
      replies.set(requestId, reply => { clearTimeout(timer); replies.delete(requestId); resolve(reply); });
      const body = Buffer.from(JSON.stringify({ action, requestId, owner: 'test:frames', origin, ...fields }));
      const length = Buffer.alloc(4); length.writeUInt32LE(body.length);
      host.stdin.write(Buffer.concat([length, body]));
    });
  }
  return { host, closed, rpc, socket };
}
