// Historical MSE experiment. Read its original player without shipping it.
import { execFileSync } from 'node:child_process';
const historical = execFileSync('git', ['show', '264b902:chrome-extension/frame-player.js'], { encoding: 'utf8' });
// Model instantaneous MSE append at the measured reply time. This measures
// missing playable time, not browser waiting events, decode or display.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fixture, flush } from './frame-player-fixture.mjs';

async function replay(file) {
  const { summary, groups } = JSON.parse(await readFile(file, 'utf8'));
  assert.ok(summary.replay && groups.length === summary.accepted && !summary.drops);
  const page = fixture('granted', { slowMse: true, player: historical });
  const video = page.document.createElement('video');
  let credits = 0, tick = 0, pictures = 0, previousAt, emptyMs = 0, gaps = 0;
  video.paused = true;
  video.playbackRate = 1;
  video.play = async () => { video.paused = false; };
  const output = page.mseOutput(video, { inputWidth: 1280, inputHeight: 720, init: '' },
    () => {}, error => { throw error; }, () => 'lowLatency', () => {}, () => credits++);
  await flush();
  const buffer = page.sourceBuffer;
  buffer.finish();
  buffer.remove = () => { buffer.updating = true; };
  for (const [i, group] of groups.entries()) {
    const at = group.sent + group.rttMs;
    const elapsed = at - (previousAt ?? at);
    assert.ok(elapsed >= 0);
    page.advance(elapsed);
    previousAt = at;
    if (!video.paused) {
      const next = video.currentTime + elapsed * video.playbackRate / 1000;
      video.currentTime = Math.min(next, tick / 90000);
      if (next > video.currentTime + 1e-6) {
        gaps++;
        emptyMs += (next - video.currentTime) * 1000 / video.playbackRate;
        video.dispatchEvent(new Event('waiting'));
      }
    }
    const duration = group.reset ? 1500 : Math.round((group.pts - groups[i-1].pts) * 45000);
    const entries = Array.from({ length: group.reset ? 1 : 2 }, (_, n) => ({ tick: tick + duration * n }));
    output.append(new Uint8Array(1), entries, duration / 90000);
    pictures += entries.length;
    tick += duration * entries.length;
    buffer.buffered = { length: 1, start: () => 0, end: () => tick / 90000 };
    do { buffer.finish(); } while (buffer.updating);
  }
  assert.equal(pictures, summary.pictures);
  assert.equal(credits, groups.length);
  assert.equal(output.pendingFragments, 0);
  output.dispose();
  return { file, pictures, gaps, emptyMs: +emptyMs.toFixed(2) };
}

const files = process.argv.slice(2);
assert.ok(files.length, 'Pass one or more check-vfg-tail replay reports');
for (const file of files) console.log(await replay(file));
