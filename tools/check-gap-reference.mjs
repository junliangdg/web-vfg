import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {fixture,flush,startPage} from './frame-player-fixture.mjs';
const width=3840,height=2160,period=1000/60;
const read=file=>readFileSync(file,'utf8');
const player=read('chrome-extension/frame-player.js');
const page=fixture('granted',{player});
const buffer=new Uint8Array(12+width*height*1.5);
function sequence(indices,{cut,split,layout,interval=period,enable=true,ordinals=indices,
  size=[width,height],nextFlags=8}={}) {
  const pair=page.framePairing();
  buffer.fill(60);
  let previous;
  return indices.map((index,i)=>{
    if (cut===i) buffer.fill(240);
    if (split===i) previous=undefined;
    const input={pts:index*period,presented:ordinals[i]};
    previous=pair(previous,input,interval,buffer.buffer,12,i>=layout?nextFlags:2,...size,enable);
    return input.keepReference?'R':input.previous?'P':'-';
  }).join('');
}
assert.equal(sequence([0,1,3,4]),'-P-R');
assert.equal(sequence([0,1,4,5],{ordinals:[0,1,2,3]}),'-P-R');
assert.equal(sequence([0,1,5,6]),'-P-P');
assert.equal(sequence([0,1,3,5,6]),'-P--P');
assert.equal(sequence([0,2,3]),'--P');
assert.equal(sequence([0,1,2,3,4,5,7,8]),'-PPPPPPP');
for (const option of [{cut:2},{cut:3},{layout:2},{layout:3},{layout:2,nextFlags:66},
  {split:2},{enable:false},{interval:21},{size:[2560,1440]},{ordinals:[0,1,5,6]}])
  assert.equal(sequence([0,1,3,4],option),'-P-P');
assert.equal(sequence([0,1,3,4],{split:3}),'-P--');
for (const negotiated of [true,false]) {
  const target=fixture('granted',{player,width,height,fps:60});
  const {session,connected}=startPage(target,{longSide:width,shortSide:height,frameRate:60},'detailed');
  const [up]=target.sockets; up.open(); const down=target.sockets[1]; down.open();
  const c=JSON.parse(up.sent.findLast(x=>typeof x==='string' && JSON.parse(x).type==='configure'));
  assert.equal(c.gapReferenceV1,true);
  await down.receive({width,height,inputWidth:width,inputHeight:height,generation:c.generation,pixelFormat:'hevc-midpoint-v1',
    asyncUplink:true,nv12:true,i420Input:true,yuvColorV1:true,annexB:true,mime:'video/mp4; codecs="hvc1.1.6.L156.90"',
    ...(negotiated&&{gapReferenceV1:true})});
  await connected;
  const sent=[];
  for (const i of [10,11,13,14]) {
    target.frame(i);target.copies.at(-1)();await flush();
    const v=new DataView(up.sent.at(-1));
    assert.ok(Math.abs(v.getFloat64(4,true)-i/60)<1e-6);
    sent.push(v.getUint32(0,true));up.receive({accepted:v.getFloat64(4,true)});
  }
  assert.deepEqual(sent,[3,2,3,negotiated?1026:2]);
  target.video.dispatchEvent(new Event('seeking'));
  down.onclose({code:1006});session.stop();assert.equal(target.openFrames,0);
}
console.log('Gap reference policy, scene changes, resets, negotiation, wire flags, ACK, seek and cleanup passed.');
