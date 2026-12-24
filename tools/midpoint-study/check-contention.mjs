import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { flush } from '../frame-player-fixture.mjs';
import { open,pts } from './contention-fixture.mjs';
import { protectTail,selectiveYield } from './contention-rules.mjs';

const KiB = 1024;
assert.deepEqual([127,128,511,512,1023,1024,2048].map(n=>protectTail(n*KiB,8)),[0,1,1,2,2,0,0]);
assert.equal(protectTail(800*KiB,15.5),.5);
const active = {pending:true,held:1,sinceComplete:18,lastCopy:30,decoding:1};
assert.equal(selectiveYield(active),8);
for (const change of [{pending:false},{held:7},{sinceComplete:15},{decoding:0}])
  assert.equal(selectiveYield({...active,...change}),0);

for (const side of ['J','R','G']) {
  const player = readFileSync('build/midpoint/'+(side==='J'?'production/frame-player':'contention-'+side)+'.js','utf8');
  for (const fps of [30,60]) {
    for (const [size,extra] of [[300,1],[700,2],[1200,0],[2048,0]]) {
      const {page,up,packets,close} = await open(player,fps);
      page.frame(10);
      page.copies[0]();
      await flush();
      up.receive({accepted:10/fps});
      up.bufferedAmount=size*KiB;
      page.frame(11);
      page.copies[1]();
      await flush();
      page.advance(size===2048 ? 16 : 8);
      page.timeout();
      const guard = side==='R' && fps===60 && extra;
      assert.equal(packets().length,guard?1:2,side+fps+'/'+size);
      if (guard) {
        page.advance(1);
        page.timeout();
        if (extra===2) {
          assert.equal(packets().length,1);
          page.advance(1);
          page.timeout();
        }
      }
      assert.equal(pts(packets()[1]),11/fps);
      up.receive({accepted:11/fps});
      close();
    }
    for (const finish of ['deadline','wake','seek','disconnect','resize','replace']) {
      const {page,up,down,packets,close} = await open(player,fps);
      page.frame(10);
      page.copies[0]();
      await flush();
      up.receive({accepted:10/fps});
      page.frame(11);
      page.frame(12);
      const wait = fps===60 && side==='G';
      assert.equal(page.copies.length,wait?2:3);
      if (finish==='seek') page.video.dispatchEvent(new Event('seeking'));
      if (finish==='disconnect') down.onclose({code:1006});
      if (finish==='resize') {
        page.video.videoWidth=1920;
        page.video.videoHeight=1080;
        page.frame(13);
      }
      const keep = ['deadline','wake','replace'].includes(finish);
      if (wait && finish==='replace') page.frame(13);
      if (wait && finish==='deadline') {
        page.advance(8);
        page.timeout();
        assert.equal(page.copies.length,3);
      }
      page.copies[1]();
      await flush();
      if (keep && wait && finish!=='deadline') {
        assert.equal(page.copies.length,2);
        page.advance(1);
        page.timeout();
        assert.equal(page.copies.length,3);
      }
      page.copies[2]?.();
      await flush();
      const expected = wait && finish==='replace' ? 13 : 12;
      assert.deepEqual(packets().map(pts),keep ? [10/fps,11/fps,expected/fps] : [10/fps]);
      close();
    }
    if (fps===60 && side==='R') {
      for (const finish of ['ack','seek','disconnect','resize']) {
        const {page,up,down,packets,close} = await open(player,fps);
        page.frame(10);
        page.copies[0]();
        await flush();
        up.bufferedAmount=700*KiB;
        page.frame(11);
        page.copies[1]();
        await flush();
        page.advance(8);
        page.timeout();
        assert.equal(packets().length,1);
        if (finish==='seek') page.video.dispatchEvent(new Event('seeking'));
        if (finish==='disconnect') down.onclose({code:1006});
        if (finish==='resize') {
          page.video.videoWidth=1920;
          page.video.videoHeight=1080;
          page.frame(12);
        }
        up.bufferedAmount=0;
        if (finish==='ack') up.receive({accepted:10/fps});
        await flush();
        assert.equal(packets().length,finish==='ack' ? 2 : 1);
        close();
      }
    }
  }
}
console.log('Isolated J/R/G passed thresholds, timers, early release, latest frame, ordered ACK, seek, resize and disconnect.');
