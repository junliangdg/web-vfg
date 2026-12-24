import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { fixture, flush, startPage } from '../frame-player-fixture.mjs';
for (const side of ['J','K']) {
  const player = readFileSync('build/midpoint/pressure-' + side + '/frame-player.js', 'utf8');
  for (const fps of [30,60]) {
    const width = 3840, height = 2160;
    const page = fixture('granted', {player,width,height,fps});
    const {session,connected} = startPage(page,{longSide:width,shortSide:height,frameRate:60},'detailed');
    const [up] = page.sockets;
    up.open();
    const [,down] = page.sockets;
    down.open();
    const { generation } = JSON.parse(up.sent.findLast(x => typeof x === 'string'));
    down.receive({width,height,inputWidth:width,inputHeight:height,generation,pixelFormat:'hevc-midpoint-v1',
      asyncUplink:true, nv12:true, i420Input:true, yuvColorV1:true, annexB:true, mime:'video/mp4; codecs="hvc1.1.6.L156.90"'});
    await connected;
    const sent = () => up.sent.filter(x => typeof x !== 'string');
    const ack = i => up.receive({accepted:new DataView(sent()[i]).getFloat64(4,true)});
    const high = 2*1024*1024;
    for (const i of [10,11]) {
      up.bufferedAmount = i === 10 ? 0 : high;
      page.frame(i);
      page.copies.at(-1)();
      await flush();
    }
    assert.equal(sent().length,1);
    page.advance(2);
    up.bufferedAmount = 0;
    ack(0);
    assert.equal(sent().length,2);
    assert.equal(page.report().profile.capture.at(-1).firstBytes,high);
    ack(1);
    for (const [index,bytes,limit] of [[12,high,16],[13,high-1,8]]) {
      up.bufferedAmount = bytes;
      page.frame(index);
      page.copies.at(-1)();
      await flush();
      page.advance(limit - 1);
      page.timeout();
      assert.equal(sent().length,index-10);
      page.advance(1);
      page.timeout();
      assert.equal(sent().length,index-9);
      ack(index-10);
    }
    page.frame(14);
    page.frame(15);
    page.copies.at(-1)();
    page.copies.at(-2)();
    await flush();
    assert.equal(sent().length,4);
    page.video.dispatchEvent(new Event('seeking'));
    down.onclose({code:1006});
    assert.equal(page.openFrames,0);
    session.stop();
  }
}
console.log('J and K passed ACK wake, water levels, deadlines, out-of-order reads, seek and disconnect.');
