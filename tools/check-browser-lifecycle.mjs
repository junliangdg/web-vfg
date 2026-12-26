// Uses the isolated browser, local sample and real popup from measure-uplink.mjs --lifecycle.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
async function processes() {
  const { stdout } = await run('pwsh.exe', ['-NoProfile', '-Command',
    'Get-Process -Name vfg-frames,webvfg-native-host -ErrorAction SilentlyContinue | ' +
    'Select-Object Name,Id,WorkingSet64 | ConvertTo-Json -Compress; exit 0'], { windowsHide: true, timeout: 5000 });
  return [JSON.parse(stdout.trim() || '[]')].flat();
}

export async function checkLifecycle({ command, session, windowId, extension, snapshot, evaluate, selectSource,
  popup, attach, click, until, dir, version }) {
  const start = performance.now();
  const checks = [];
  async function record(label) {
    const { pts, size, sourceReady, audio, visibility, visible, status, report } = await snapshot();
    const { drawnSynthetic, accepted, resets } = report?.counters ?? {};
    const state = { label, elapsed: Math.round(performance.now() - start), pts, size, sourceReady, audio, visibility,
      visible, status, drawnSynthetic, accepted, resets, processes: await processes() };
    checks.push(state);
    console.log(label, state.elapsed, { pts, visible, drawnSynthetic, processes: state.processes.map(p => p.Id) });
    await writeFile(join(dir, 'states.json'), JSON.stringify({ chrome: version.product, checks }, null, 2));
    return state;
  }
  const bounds = windowState => command('Browser.setWindowBounds', { windowId, bounds: { windowState } });
  async function minimize(label) {
    await bounds('minimized');
    await wait(700);
    const state = await record(label);
    assert.equal(state.visibility, 'hidden');
    assert.equal(state.visible, false);
    return state;
  }
  async function recover(label, previous = 0, paused = false) {
    const since = performance.now();
    if (paused) await evaluate(session, selectSource + '.play()', true);
    else {
      await bounds('normal');
      await command('Page.bringToFront', {}, session);
    }
    await until(async () => {
      const state = await snapshot();
      return state.visible && state.report?.counters.drawnSynthetic > previous;
    }, label + ' new enhanced frame');
    const first = await record(label + ' restored in ' + Math.round(performance.now() - since) + ' ms');
    await wait(1500);
    const playing = await record(label + ' playing');
    assert.ok(playing.drawnSynthetic > first.drawnSynthetic + 5);
    assert.notEqual(playing.pts, first.pts);
    if (first.audio) assert.ok(playing.audio > first.audio);
    return playing;
  }
  await bounds('normal');
  await wait(1200);
  const initial = await record('initial');
  assert.deepEqual(initial.processes.map(p => p.Name).sort(), ['vfg-frames', 'webvfg-native-host'],
    'Run without other Web VFG sessions so the test can attribute the processes.');
  for (let i = 1; i <= 2; i++) {
    const hidden = await minimize('short ' + i);
    await wait(1600);
    assert.equal((await snapshot()).report.counters.accepted, hidden.accepted);
    const playing = await recover('short ' + i, hidden.drawnSynthetic);
    assert.deepEqual(playing.processes.map(p => p.Id), initial.processes.map(p => p.Id));
  }

  await minimize('disconnect');
  const target = await until(async () => (await command('Target.getTargets')).targetInfos.find(t =>
    t.type === 'service_worker' && t.url.startsWith('chrome-extension://' + extension + '/')), 'test extension worker');
  const worker = await attach(target.targetId);
  try {
    // Stop only this profile's native session, leaving the auto-enhance preference on.
    await evaluate(worker, `(async () => {
      const { sessionId } = await nativeRequest({ action: 'status' });
      if (!sessionId) throw Error('No test session');
      await nativeRequest({ action: 'stop', sessionId });
    })()`);
  } finally {
    await command('Target.detachFromTarget', { sessionId: worker });
  }
  await wait(2600);
  assert.ok((await record('disconnected')).status);
  await recover('disconnect');
  await minimize('freeze');
  await command('Page.setWebLifecycleState', { state: 'frozen' }, session);
  await wait(2000);
  assert.ok(!(await processes()).some(p => p.Name === 'vfg-frames'));
  await command('Page.setWebLifecycleState', { state: 'active' }, session);
  await recover('freeze');

  await minimize('long');
  await wait(32000);
  assert.ok(!(await record('hidden 33s')).processes.some(p => p.Name === 'vfg-frames'));
  await wait(32000);
  assert.deepEqual((await record('hidden 65s')).processes, []);
  await recover('long');
  await evaluate(session, selectSource + '.pause()');
  await wait(32000);
  assert.ok(!(await record('paused 32s')).processes.some(p => p.Name === 'vfg-frames'));
  assert.ok(await evaluate(session, selectSource + '.paused'));
  await recover('manual play', 0, true);

  const menu = await popup();
  await until(() => evaluate(menu, "document.querySelector('#auto-enhance')?.checked"), 'stop button');
  await click(menu, '#auto-enhance');
  await wait(1000);
  const stopped = await record('1s after stop');
  await wait(5500);
  const original = await record('7s after stop');
  for (const state of [stopped, original]) {
    assert.deepEqual(state.processes, []);
    assert.ok(!state.visible && state.drawnSynthetic === undefined && state.sourceReady >= 2);
  }
  assert.notEqual(original.pts, stopped.pts);
  if (stopped.audio) assert.ok(original.audio > stopped.audio);
}
