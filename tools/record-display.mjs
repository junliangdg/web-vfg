import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

export async function recordDisplay({ command, complete, dir, index }) {
  const { processInfo } = await command('SystemInfo.getProcessInfo');
  const gpuPid = processInfo.find(p => p.type === 'GPU').id;
  await command('Tracing.start', { traceConfig: { recordMode: 'recordUntilFull', traceBufferSizeInKb: 131072,
    includedCategories: ['media', 'gpu', 'blink.user_timing'] }, transferMode: 'ReturnAsStream' });
  const output = join(dir, 'present-' + index + '.csv');
  const etw = spawn(resolve('build/sdk-cache/PresentMon-2.6.0-x64.exe'), [
    '--process_id', String(gpuPid), '--v1_metrics', '--qpc_time_ms',
    '--timed', '8', '--terminate_after_timed', '--no_track_input', '--no_console_stats',
    '--session_name', 'WebVfgDisplay' + process.pid, '--output_file', output
  ], { windowsHide: true });
  let log = '';
  for (const stream of [etw.stdout, etw.stderr]) stream.on('data', data => { log += data; });
  await once(etw, 'spawn');
  const closed = once(etw, 'close');
  return async () => {
    await command('Tracing.end');
    const timeout = new AbortController();
    const result = await Promise.race([complete, wait(15000, null, { signal: timeout.signal })]);
    timeout.abort();
    assert.ok(result?.stream && !result.dataLossOccurred, 'Chrome trace incomplete');
    const chunks = [];
    for (;;) {
      const part = await command('IO.read', { handle: result.stream, size: 262144 });
      chunks.push(Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8'));
      if (part.eof) break;
    }
    await command('IO.close', { handle: result.stream });
    const [exit] = await closed;
    assert.ok(exit === 0 && !/lost|dropped events/i.test(log), log || 'PresentMon failed');
    const { traceEvents } = JSON.parse(Buffer.concat(chunks));
    const names = new Set(['webvfg-display-clock', 'VideoResourceUpdater::ObtainFrameResource',
      'VideoFrameSubmitter::SubmitFrame', 'VideoFrameCompositor::SetCurrentFrame',
      'MojoVideoDecoder::OnVideoFrameDecoded', 'DCompPresenter::Present']);
    const events = traceEvents.filter(e => names.has(e.name)).map(({ name, ts, dur, ph, tid, pid, args }) =>
      ({ name, ts, dur, ph, tid, pid, args: { frame: args?.frame, Timestamp: args?.Timestamp } }));
    await writeFile(join(dir, 'display-' + index + '.json'), JSON.stringify({ gpuPid, events, log }));
  };
}
