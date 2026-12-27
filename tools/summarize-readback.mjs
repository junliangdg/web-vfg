// Count sent frames, not copy attempts. Accept measure-uplink run.json and
// the older upload-only report.json. Never print page URLs or stream tickets.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

async function* readReports(files) {
  for (const file of files) yield JSON.parse(await readFile(file, 'utf8'));
}

export async function summarizeReadback(reports) {
  const seen = new Set(), groups = new Map();
  const skipped = { unrelated: 0, duplicate: 0, incomplete: 0 };
  for await (const data of reports) {
    const url = URL.parse(data.url);
    const report = data.finish?.report ?? data.result?.report;
    const profile = report?.profile;
    if (!profile?.capture || !url || !['https:', 'http:'].includes(url.protocol) ||
        /^(localhost|127\..*|\[::1\])$/.test(url.hostname)) {
      skipped.unrelated++;
      continue;
    }
    const playback = !!data.finish;
    const [from, to] = playback ? data.sourceWindow ?? [] : [data.summary?.mediaStart, data.summary?.mediaEnd];
    const source = data.result?.source;
    const start = playback ? data.start?.pts : source?.[0]?.pts / 1000;
    const end = playback ? data.finish.pts : source?.at(-1)?.pts / 1000;
    const inWindow = row => row.pts >= from * 1000 && row.pts < to * 1000;
    const rows = profile.capture.filter(inWindow);
    if (![start, from, to, end].every(Number.isFinite) || !(start <= from && from < to && to <= end) ||
        data.result?.timedOut || !rows.length ||
        (!playback && rows.length !== data.summary.sent) ||
        (playback && data.start.report?.generation !== report.generation) ||
        (profile.capture[0].sourceId > 0 && profile.capture[0].pts > from * 1000)) {
      skipped.incomplete++;
      continue;
    }
    const id = JSON.stringify([data.url, data.fromQpc ?? data.timeOrigin, profile.capture[0].at, from, to]);
    if (seen.has(id)) { skipped.duplicate++; continue; }
    seen.add(id);
    const { inputWidth, inputHeight } = report.settings ?? {};
    assert.ok(Number.isSafeInteger(inputWidth) && inputWidth > 0 && inputWidth % 2 === 0 &&
      Number.isSafeInteger(inputHeight) && inputHeight > 0 && inputHeight % 2 === 0, 'Expected even input dimensions');
    const name = [url.hostname, playback ? 'playback' : 'upload', inputWidth + 'x' + inputHeight].join(' ');
    const group = groups.get(name) ?? { runs: 0, sent: 0, NV12: 0, I420: 0, RGBA: 0, sharedNV12: 0,
      rgbaAttempts: 0, extraBytes: 0, reasons: {} };
    groups.set(name, group);
    group.runs++;
    if (!profile.rgbaFallbacks) group.rgbaAttempts = null;
    else if (group.rgbaAttempts !== null) group.rgbaAttempts += profile.rgbaFallbacks.filter(inWindow).length;
    for (const row of rows) {
      assert.ok(['NV12', 'I420', 'RGBA'].includes(row.format), 'Unknown upload format');
      group.sent++;
      group[row.format]++;
      if (row.format === 'NV12' && row.sharedReadback) group.sharedNV12++;
      if (row.format !== 'RGBA') continue;
      const key = (row.rgbaReason ?? 'unknown') + '/' + (row.sourceFormat ?? 'unknown');
      const reason = group.reasons[key] ??= { sent: 0, extraBytes: 0 };
      const extra = inputWidth * inputHeight * 2.5;
      reason.sent++;
      reason.extraBytes += extra;
      group.extraBytes += extra;
    }
    group.rgbaPercent = 100 * group.RGBA / group.sent;
  }
  return { groups: Object.fromEntries(groups), skipped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.ok(process.argv.length > 2, 'Usage: node tools/summarize-readback.mjs <run.json|report.json> ...');
  console.log(JSON.stringify(await summarizeReadback(readReports(process.argv.slice(2))), null, 2));
}
