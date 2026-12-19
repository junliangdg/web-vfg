// Measure synchronous staging and WebSocket enqueue, without Host/GPU noise.
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localChrome, productionPacker } from './local-readback-chrome.mjs';

function makeCopier() {
  // Import m.a (shared) and m.b (ordinary), export c(dst, src, endSrc).
  const imports = [2, 1,109,1,97,2,3,1, 0x80,0x80,4, 1,109,1,98,2,0,1];
  const body = [0,3,64]; // loop
  for (const offset of [0,16,32,48]) {
    body.push(32,0, 32,1, 253,0,4,offset, 253,11,68,1,offset); // v128.load 0, v128.store 1
  }
  for (const i of [0,1]) body.push(32,i,65,0xc0,0,106,33,i); // pointer += 64
  body.push(32,1,32,2,73,13,0,11,11); // br_if src < end
  return new WebAssembly.Module(Uint8Array.from([0,97,115,109,1,0,0,0,
    1,7,1,96,3,127,127,127,0, 2,imports.length,...imports, 3,2,1,0,7,5,1,1,99,0,0,
    10,body.length+2,1,body.length,...body]));
}

async function probe(path, makeCopier, warmup, packSharedPixels) {
  const ws = new WebSocket('ws://' + location.host + path);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(Error('WS failed')); });
  const length = 1280 * 720 * 3 / 2;
  const pages = Math.ceil((length + 12) / 65536);
  const a = new WebAssembly.Memory({ shared: true, initial: pages, maximum: pages });
  const b = new WebAssembly.Memory({ initial: pages });
  const source = new Uint8Array(a.buffer, 0, length);
  const packet = new Uint8Array(length + 12);
  const view = new Uint8Array(b.buffer, 0, length + 12);
  for (let i = 0; i < length; ++i) source[i] = i * 37;
  const tests = {};
  let copy;
  try { copy = new WebAssembly.Instance(makeCopier(), {m: {a,b}}).exports.c; tests.simd = true; }
  catch (error) { tests.simd = String(error); }
  try { ws.send(source); tests.sharedSend = true; } catch (error) { tests.sharedSend = String(error); }
  const result = { tests, runs: [] };
  function publish() { document.documentElement.dataset.result = JSON.stringify(result); }
  async function run(mode) {
    const rows = [];
    const simd = mode === 'simd';
    const dst = simd ? view : packet;
    const outbound = simd ? view : packet.buffer;
    dst.fill(255);
    let maxQueue = 0;
    for (let i = 0; i < 132; i++) {
      await new Promise(requestAnimationFrame);
      if (ws.readyState !== 1 || ws.bufferedAmount > length * 8) throw Error('WS stalled');
      source[0] = i;
      const start = performance.now();
      if (simd) copy(12, 0, length);
      else if (mode === 'words') packSharedPixels(packet.buffer, 12, source);
      else new Uint8Array(packet.buffer, 12).set(source);
      const packed = performance.now();
      ws.send(outbound);
      const end = performance.now();
      maxQueue = Math.max(maxQueue, ws.bufferedAmount);
      if (i >= 12) rows.push([packed - start, end - packed, end - start]);
    }
    if (!source.every((byte, i) => dst[i + 12] === byte)) throw Error('Copy mismatch');
    const stats = [0,1,2].map(index => {
      const times = rows.map(row => row[index]).sort((a,b) => a-b);
      return [.5,.95,.99].map(q => +times[Math.ceil(times.length*q)-1].toFixed(3));
    });
    result.runs.push({ mode, maxQueue, stats, rows });
    publish();
  }
  if (copy && warmup) {
    for (let i = 0; i < 30000; ++i) copy(12, 0, 64);
  }
  for (const mode of copy ? ['set','words','simd','simd','words','set'] : ['set','words','words','set']) await run(mode);
  ws.close();
  result.done = true;
  publish();
}

const [file, folder, option] = process.argv.slice(2);
const warmup = option === '--warmup';
const path = '/' + randomUUID();
const packer = await productionPacker();
await localChrome({ file, folder, config: {seconds: 1, warmup}, modes: ['strict'],
  onRun({ rows, ...metrics }) { console.log(JSON.stringify(metrics)); },
  async setup({ extension, origin, server }) {
    // Discard all client bytes. This listener never processes application messages.
    server.on('upgrade', (request, socket) => {
      if (request.url !== path || request.headers.origin !== origin) return socket.destroy();
      const accept = createHash('sha1').update(request.headers['sec-websocket-key'] +
        '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.on('error', () => socket.destroy());
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      socket.resume();
    });
    await writeFile(join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Pack probe', version: '1',
      content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['probe.js'], world: 'ISOLATED' }] }));
    await writeFile(join(extension, 'probe.js'), 'if(location.origin === ' + JSON.stringify(origin) + ') (' + probe + ')(' +
      JSON.stringify(path) + ',' + makeCopier + ',' + warmup + ',' + packer + ').catch(error=>document.documentElement.dataset.failure=String(error.stack || error))');
  }
});
