import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const names = process.argv.slice(2);
assert.ok([2,4].includes(names.length), 'Pass two AB or four ABBA report directories');
const load = (name, file) => JSON.parse(readFileSync('build/midpoint/' + name + '/' + file + '.json', 'utf8'));
const stats = a => [.5, .95, .99].map(q => +a.toSorted((x,y) => x - y)[Math.ceil(q * a.length) - 1].toFixed(2));
function compare(a,b) {
  const control = load(a,'run'), trial = load(b,'run');
  for (const key of ['sourceFps','sample','readbackSlots','testUpload','expectedTransport'])
    assert.equal(control[key], trial[key]);
  assert.equal(control.version.product, trial.version.product);
  assert.deepEqual(control.start.size, trial.start.size);
  assert.notEqual(control.side, trial.side);
  for (const name of [a,b]) {
    const results = load(name,'display').results;
    assert.equal(results.direct, results.groups);
    assert.equal(results.competition.matched, results.pairs);
    assert.equal(results.sinceStartUnmatched, 0);
    assert.ok(Number.isFinite(results.intervalP99));
  }
  // Full coverage metrics are in display.json. This subset only tests how
  // sensitive latency is to the change in unambiguous display matches.
  function common(file, series, key, fields) {
    const left = load(a,file)[series], right = load(b,file)[series];
    const other = new Map(right.map(row => [key(row),row]));
    assert.equal(other.size, right.length);
    assert.equal(new Set(left.map(key)).size, left.length);
    const pairs = left.filter(row => other.has(key(row))).map(row => [row, other.get(key(row))]);
    return Object.fromEntries(fields.map(k => {
      const valid = pairs.filter(pair => pair.every(x => Number.isFinite(x[k])));
      assert.ok(valid.length);
      return [k, { count: valid.length, control: stats(valid.map(([x]) => x[k])),
        trial: stats(valid.map(([,y]) => y[k])), delta: stats(valid.map(([x,y]) => y[k]-x[k])) }];
    }));
  }
  return { a, b, shown: common('display','shown', x => [x.tick,x.synthetic].join('/'), ['latency']),
    ...(trial.side==='V' && [a,b].every(n=>existsSync('build/midpoint/'+n+'/pauses.json')) &&
      {clean:common('pauses','clean',x=>[x.pts,x.count].join('/'),['rtt','down'])}),
    inputs: common('stages','rows', x => [x.pts,Number.isFinite(x.encode)].join('/'), ['copy','rtt','toReady']) };
}
const comparisons = [compare(names[0], names[1])];
if (names.length === 4) comparisons.push(compare(names[3], names[2]));
console.log(JSON.stringify(comparisons, null, 2));
