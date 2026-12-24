import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { flush } from '../frame-player-fixture.mjs';
import { open,pts,high } from './contention-fixture.mjs';

for (const side of ['J','M','F','T']) {
  const player = readFileSync('build/midpoint/pressure-'+side+'/frame-player.js','utf8');
  for (const fps of [30,60]) {
    const guard = fps===60 && 'MT'.includes(side);
    const early = fps===60 && 'FT'.includes(side);
    for (const wake of ['clear','complete','deadline','hard']) {
      const {page,up,packets,close} = await open(player,fps);
      up.bufferedAmount = wake==='hard' ? high : high/2;
      page.frame(10);
      page.frame(11);
      page.copies[0]();
      await flush();
      page.advance(8);
      page.timeout();
      assert.equal(packets().length,guard || wake==='hard' ? 0 : 1);
      if (wake==='complete') {
        page.copies[1]();
        await flush();
      } else {
        if (wake==='clear') up.bufferedAmount = 0;
        if (!packets().length) {
          page.advance(wake==='hard' ? 8 : wake==='deadline' ? 3 : 1);
          page.timeout();
        }
        assert.equal(packets().length,1);
        page.copies[1]();
        await flush();
      }
      assert.equal(pts(packets()[0]),10/fps);
      up.bufferedAmount = 0;
      up.receive({accepted:10/fps});
      assert.deepEqual(packets().map(pts),[10/fps,11/fps]);
      up.receive({accepted:11/fps});
      close();
    }
    for (const finish of ['seek','resize','disconnect','failure','normal']) {
      const {page,up,down,packets,close} = await open(player,fps);
      for (const i of [10,11,12,13]) page.frame(i);
      assert.equal(page.copies.length,2);
      page.copyTargets[0].fill(42);
      page.copyTargets[1].fill(43);
      page.copies[1]();
      await flush();
      const send = up.send.bind(up);
      let copies;
      up.send = packet => {
        if (typeof packet!=='string' && copies===undefined) {
          copies = page.copies.length;
          page.copyTargets[2]?.fill(44);
          if (finish==='failure') throw new Error('Simulated socket failure');
        }
        send(packet);
      };
      page.copies[0]();
      await flush();
      assert.equal(copies,early ? 3 : 2,side+fps);
      if (finish!=='failure') {
        assert.deepEqual(packets().map(pts),[10/fps,11/fps]);
        assert.equal(page.copyTargets[2].buffer,page.copyTargets[0].buffer);
        page.copyTargets[2].fill(44);
        for (const [i,packet] of packets().entries()) {
          assert.ok(new Uint8Array(packet,12).every(b=>b===42+i));
          up.receive({accepted:pts(packet)});
        }
        if (finish==='seek') page.video.dispatchEvent(new Event('seeking'));
        if (finish==='resize') {
          page.video.videoWidth = 1920;
          page.video.videoHeight = 1080;
          page.frame(14);
        }
        if (finish==='disconnect') down.onclose({code:1006});
      }
      page.copies[2]?.();
      await flush();
      if (finish==='normal') assert.deepEqual(packets().map(pts),[10/fps,11/fps,13/fps]);
      else assert.equal(packets().length,finish==='failure' ? 0 : 2);
      close();
    }
    if (fps===60) {
      // The head takes the last admission. Reusing its slot must wait for ACK.
      const {page,up,packets,close} = await open(player,fps);
      for (let i=10;i<13;i++) {
        page.frame(i);
        page.copies.at(-1)();
        await flush();
      }
      for (const i of [13,14,15]) page.frame(i);
      page.copies[4]();
      page.copies[3]();
      await flush();
      assert.equal(packets().length,4);
      assert.equal(page.copies.length,5);
      up.receive({accepted:10/fps});
      assert.equal(packets().length,5);
      assert.equal(page.copies.length,5);
      up.receive({accepted:11/fps});
      assert.equal(page.copies.length,6);
      page.copies[5]();
      await flush();
      assert.deepEqual(packets().map(pts),[10,11,12,13,14,15].map(i=>i/fps));
      close();
    }
  }
}
console.log('J/M/F/T 4K30/60 passed guard, credits, wakeups, ordered bytes under reuse, replacement, seek, resize, disconnect and send failure.');
