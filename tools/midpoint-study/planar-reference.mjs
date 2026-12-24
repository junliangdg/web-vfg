import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { join } from 'node:path';

// Compare both output read modes to a decoder independent of Chrome. The
// same software I420 source can produce inconsistent canvas RGB values.
export function checkPlanarBars(check) {
  const { width, height } = check.original;
  assert.ok(['odd.webm', 'even.webm'].includes(check.label));
  const result = spawnSync(process.env.FFMPEG ?? 'build/sdk-cache/ffmpeg/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe',
    ['-hide_banner','-loglevel','error','-i', join('build/midpoint/bars',check.label),
     '-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','-'],
    { windowsHide: true, maxBuffer: width * height * 3 + 65536 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr?.toString());
  assert.equal(result.stdout.length, width * height * 3);
  const rgb = [];
  for (let i = 0; i < 8; i++) for (let c = 0; c < 3; c++) {
    const x = Math.floor((i + .5) * width / 8), y = Math.floor(height / 2);
    let sum = 0;
    for (let dy = -4; dy < 4; dy++) for (let dx = -4; dx < 4; dx++)
      sum += result.stdout[((y+dy)*width+x+dx)*3+c];
    rgb.push(sum / 64);
  }
  const errors = row => ['rgb','accelerated'].map(key => Math.max(...row[key].map((v,i) => Math.abs(v-rgb[i]))));
  const sourceErrors = errors(check.original), outputErrors = check.rows.map(errors);
  const maxOutputError = Math.max(...outputErrors.flat());
  assert.ok(sourceErrors[1] <= 3 && maxOutputError <= 3 && check.gpuError <= 3, JSON.stringify({sourceErrors,maxOutputError}));
  return { rgb, sourceErrors, maxOutputError };
}
