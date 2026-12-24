import assert from 'node:assert/strict';
import { fixture, startPage } from '../frame-player-fixture.mjs';

const width = 3840, height = 2160, high = 2*1024*1024;
const pts = packet => new DataView(packet).getFloat64(4,true);
async function open(player,fps) {
  const page = fixture('granted',{player,width,height,fps});
  const {session,connected} = startPage(page,{longSide:width,shortSide:height,frameRate:60},'detailed');
  const [up] = page.sockets;
  up.open();
  const [,down] = page.sockets;
  down.open();
  const {generation} = JSON.parse(up.sent.findLast(x=>typeof x==='string'));
  down.receive({width,height,inputWidth:width,inputHeight:height,generation,pixelFormat:'hevc-midpoint-v1',
    asyncUplink:true,nv12:true,i420Input:true,yuvColorV1:true,annexB:true,mime:'video/mp4; codecs="hvc1.1.6.L156.90"'});
  await connected;
  const packets = () => up.sent.filter(x=>typeof x!=='string');
  const close = () => { session.stop(); assert.equal(page.openFrames,0); };
  return {page,up,down,packets,close};
}
export {open,pts,high};
