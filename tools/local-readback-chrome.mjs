import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

export async function productionPacker() {
  const script = await readFile(new URL('../chrome-extension/frame-player.js', import.meta.url), 'utf8');
  return script.match(/function packSharedPixels\([\s\S]+?\n  }/)[0];
}

export async function localChrome({ file, folder, config, modes, setup, onRun, serve, onPage, display }) {
  const { size } = await stat(file);
  const dir = resolve(folder);
  await mkdir(dir);
  const extension = await mkdtemp(join(dir, 'extension-'));

  const server = createServer((request, response) => {
    if (serve?.(request, response)) return;
    if (request.url !== '/sample.mp4') {
      response.setHeader('Content-Type', 'text/html');
      if (request.url === '/strict') response.setHeader('Content-Security-Policy',
        "default-src 'none'; media-src 'self' blob:; worker-src 'none'; frame-src 'none'; connect-src 'none'");
      return response.end('<!doctype html><video muted playsinline width="640" height="360" src="/sample.mp4"></video>');
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
    const first = range ? +range[1] : 0;
    const last = range?.[2] ? Math.min(size - 1, +range[2]) : size - 1;
    if (first > last) { response.writeHead(416); return response.end(); }
    response.writeHead(range ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
      'Content-Length': last - first + 1, ...(range && { 'Content-Range': 'bytes ' + first + '-' + last + '/' + size }) });
    const stream = createReadStream(file, { start: first, end: last });
    response.on('close', () => stream.destroy());
    stream.on('error', () => response.destroy());
    stream.pipe(response);
  });
  await new Promise(ready => server.listen(0, '127.0.0.1', ready));
  server.unref();
  const origin = 'http://127.0.0.1:' + server.address().port;
  await setup({ extension, origin, server });
  const chrome = spawn(join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'), [
    ...(display ? ['--window-size=1450,950'] : ['--headless=new']),
    '--no-first-run', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
    '--disable-background-networking', '--user-data-dir=' + join(dir, 'profile'), 'about:blank',
  ], { windowsHide: !display, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  await once(chrome, 'spawn');
  const close = once(chrome, 'close');
  let id = 0, buffer = '';
  const pending = new Map();
  const contexts = new Map();
  let extensionId;
  let traceComplete;
  chrome.stdio[3].on('error', () => {});
  chrome.stdio[4].setEncoding('utf8');
  chrome.stdio[4].on('data', data => {
    buffer += data;
    for (let end; (end = buffer.indexOf('\0')) >= 0;) {
      const response = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (response.method === 'Tracing.tracingComplete') traceComplete?.(response.params);
      if (onPage && response.method === 'Runtime.executionContextCreated') {
        const context = response.params.context;
        if (context.auxData?.type === 'isolated' && context.origin.startsWith('chrome-extension://') &&
            new URL(context.origin).hostname === extensionId) contexts.set(response.sessionId, context);
      }
      pending.get(response.id)?.(response);
    }
  });
  function command(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const number = ++id;
      const timer = setTimeout(() => { pending.delete(number); reject(Error(`${method} timed out`)); }, display ? 25000 : 7000);
      pending.set(number, result => {
        clearTimeout(timer);
        pending.delete(number);
        if (result.error) reject(Error(result.error.message));
        else resolve(result.result);
      });
      chrome.stdio[3].write(JSON.stringify({ id: number, method, params, sessionId }) + '\0');
    });
  }

  let finishDisplay;
  try {
    const browser = (await command('Browser.getVersion')).product;
    extensionId = (await command('Extensions.loadUnpacked', { path: extension })).id;
    for (const [index, mode] of modes.entries()) {
      const { targetId } = await command('Target.createTarget', { url: origin + '/' + mode });
      const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
      if (onPage) {
        await command('Runtime.enable', {}, sessionId);
        const deadline = Date.now() + 10000;
        while (!contexts.has(sessionId) && Date.now() < deadline) await wait(30);
        const world = contexts.get(sessionId);
        if (!world) throw Error('Missing local extension context');
        contexts.delete(sessionId);
        if (display) {
          await command('Page.bringToFront', {}, sessionId);
          await wait(1200);
          const complete = new Promise(resolve => { traceComplete = resolve; });
          finishDisplay = await display({ command, complete, dir, index });
        }
        await onPage({ origin, index, call: async (functionDeclaration, value) => {
          const response = await command('Runtime.callFunctionOn', { executionContextId: world.id, functionDeclaration,
            arguments: [{ value }], returnByValue: true }, sessionId);
          if (response.exceptionDetails) throw Error('Test extension call failed');
          return response.result.value;
        } });
      }
      const timeout = Date.now() + 45000 + config.seconds * 30000;
      let count = -1;
      for (;;) {
        const { result } = await command('Runtime.evaluate', { expression: 'document.documentElement?.dataset.failure || document.documentElement?.dataset.result' }, sessionId);
        if (result.value) {
          if (!result.value.startsWith('{')) throw Error(result.value);
          const data = JSON.parse(result.value);
          if (count !== data.runs.length || data.done) {
            await writeFile(join(dir, mode + (onPage ? '-' + index : '') + '.json'), JSON.stringify({ browser, config, ...data }));
            if (count < 0) console.log(browser, mode, data.tests ?? '', data.violations ?? '');
            for (const metrics of data.runs.slice(Math.max(0,count))) onRun(metrics);
            count = data.runs.length;
          }
          if (data.done) break;
        }
        if (Date.now() > timeout) throw Error('Benchmark timed out');
        await wait(500);
      }
      const finish = finishDisplay;
      finishDisplay = undefined;
      await finish?.();
      await command('Target.closeTarget', { targetId });
    }
  } finally {
    await finishDisplay?.().catch(() => {});
    await command('Browser.close').catch(() => chrome.kill());
    await close;
    server.close();
  }
}
