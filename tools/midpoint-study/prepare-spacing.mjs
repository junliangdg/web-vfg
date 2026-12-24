import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';

const root = 'build/midpoint';
const file = '/frame-player.js';
const current = readFileSync(root + '/production' + file, 'utf8').replaceAll('\r\n', '\n');
assert.equal(current, readFileSync('chrome-extension' + file, 'utf8').replaceAll('\r\n', '\n'),
  'Rebuild the extension and run prepare.mjs first.');
function save(name, source) {
  cpSync(root + '/production', root + '/' + name, { recursive: true });
  writeFileSync(root + '/' + name + file, source);
}
// The historical control and the warm-up-only ablation never ship.
let prior = current;
function change(a, b) {
  assert.ok(prior.includes(a) && prior.indexOf(a) === prior.lastIndexOf(a), a);
  prior = prior.replace(a, () => b);
}
function removeBlock(start, end) {
  const from = prior.indexOf(start), to = prior.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  change(prior.slice(from, to), '');
}
change(' + input.gapAdvance;', ';');
save('early', prior);
removeBlock('      if (previous && width * height >= 3840 * 2160 && interval < 22)', '      const allowRecovery');
removeBlock('        // Once warm,', '        const group = { entries, original');
change('spacing, advance };', 'spacing };');
change('clock + entry.pts - g.advance;', 'clock + entry.pts;');
change('due + g.advance + Math.min(9', 'due + Math.min(9');
change('let delay = initialDelay, targetLead = initialDelay,', 'let delay = initialDelay,');
change('delay = targetLead = initialDelay;', 'delay = initialDelay;');
change('        entry.targetLeadMs = targetLead = delay - g.advance;\n', '');
change('        entry.playbackRate = 1;', '        entry.targetLeadMs = delay;\n        entry.playbackRate = 1;');
change('targetLeadMs: targetLead, rate:', 'targetLeadMs: delay, rate:');
change('leadMs: targetLead };', 'leadMs: delay };');
save('prior', prior);
