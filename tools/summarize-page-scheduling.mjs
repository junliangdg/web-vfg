// Read local check-page-scheduling reports without launching Chrome.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const folders = process.argv.slice(2);
assert.ok(folders.length, 'Pass one or more scheduling report directories');
const round = n => +n.toFixed(2);
for (const folder of folders) {
  const runs = [];
  const files = (await readdir(folder)).filter(name => /^strict-[0-9]+[.]json$/.test(name));
  assert.ok(files.length, folder);
  for (const name of files) {
    const { config, done, runs: [run] } = JSON.parse(await readFile(join(folder, name), 'utf8'));
    assert.ok(done && config.order.length === files.length && run.elapsed > 0);
    runs.push(run);
  }
  for (const version of new Set(runs.map(run => run.version))) {
    const group = runs.filter(run => run.version === version);
    const sum = f => group.reduce((total, run) => total + f(run), 0);
    const seconds = sum(run => run.elapsed) / 1000;
    const counts = Object.fromEntries(Object.keys(group[0].delta).map(key => [key, sum(run => run.delta[key])]));
    const rates = Object.fromEntries(Object.keys(group[0].rates).map(key => [key, round(counts[key] / seconds)]));
    const meanUs = Object.fromEntries(Object.keys(group[0].times).map(key => [key,
      round(1000 * sum(run => run.times[key].ms) / sum(run => run.times[key].calls))]));
    const gaps = {};
    if (group.every(run => run.events)) for (const kind of ['capture', 'presented']) {
      const stats = gaps[kind] = { intervals: 0, skipped: 0, dispatchUnder1Ms: 0, withoutSend: 0 };
      const samples = { previousCallback: [], interval: [], dispatch: [], send: [] };
      // Some older reports injected a load but did not record its times.
      if (group.every(run => !run.busy || run.events.some(e => e[0] === 'busy'))) stats.withBusy = 0;
      for (const { events } of group) {
        let previous;
        for (const event of events) {
          const [key, start, , now, , ordinal] = event;
          if (key !== kind) continue;
          if (previous && ordinal > previous[5] + 1) {
            const between = events.filter(([, t, ms]) => t < start && t + ms > previous[1]);
            const sends = between.filter(([name]) => name === 'sendInput');
            stats.intervals++;
            stats.skipped += ordinal - previous[5] - 1;
            if (start - now < 1) stats.dispatchUnder1Ms++;
            if (!sends.length) stats.withoutSend++;
            if ('withBusy' in stats && between.some(([name]) => name === 'busy')) stats.withBusy++;
            samples.previousCallback.push(previous[2]);
            samples.interval.push(start - previous[1]);
            samples.dispatch.push(start - now);
            samples.send.push(sends.reduce((total, event) => total + event[2], 0));
          }
          previous = event;
        }
      }
      if (stats.intervals) stats.p95Ms = Object.fromEntries(Object.entries(samples).map(([key, values]) =>
        [key, round(values.sort((a, b) => a - b)[Math.ceil(.95 * values.length) - 1])]));
    }
    console.log(JSON.stringify({ folder, version, runs: group.length, seconds, rates, meanUs, gaps, counts }));
  }
}
