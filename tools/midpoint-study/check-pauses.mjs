import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fixture, flush, startPage } from '../frame-player-fixture.mjs';
async function check(fixed,mode) {
  const build=fixed ? (mode==='control'?'light-J':'light-V') : 'pause-study';
  const player=readFileSync('build/midpoint/'+build+'/frame-player.js','utf8');
  const payload=new Uint8Array(2*1024*1024+3).fill(23);
  payload.set([0,0,0,1,64,1]);
  const writes=[];
  let release;
  const track={async write(f){
    writes.push(f.timestamp);
    if (mode==='slow') await new Promise(done=>{release=done;});
  },chunkType:class {
    constructor(init) {
      const data=init.transfer && mode!=='ignore' ? structuredClone(init.data,{transfer:init.transfer}) : init.data;
      this.byteLength=data.byteLength;
      this.timestamp=init.timestamp;
      this.data=data.slice();
      if (mode==='fail') throw Error('injected after transfer');
    }
  }};
  const page=fixture('granted',{player,track,width:3840,height:2160,fps:60});
  const {session,connected}=startPage(page,{longSide:3840,shortSide:2160,frameRate:60},'detailed');
  const [up]=page.sockets;
  up.open();
  const down=page.sockets[1]; down.open();
  const config=()=>JSON.parse(up.sent.findLast(x=>typeof x==='string' && JSON.parse(x).type==='configure'));
  const {generation,width,height}=config();
  down.receive({generation,inputWidth:width,inputHeight:height,width,height,nv12:true,i420Input:true,
    asyncUplink:true,yuvColorV1:true,pixelFormat:'hevc-midpoint-v1',annexB:true,mime:'video/mp4; codecs="hvc1.1.6.L156.90"'});
  await connected;
  if (!fixed && mode!=='control') page.outputVideo.dispatchEvent(new Event('webvfg-move'));
  for (const i of [10,11]) {
    page.frame(i);
    page.copies.at(-1)();
    await flush();
    const pts=new DataView(up.sent.at(-1)).getFloat64(4,true);
    assert.equal(pts,i/60);
    up.receive({accepted:pts});
    const pair=i===11;
    const buffer=new ArrayBuffer(56+(pair?payload.length:0));
    const view=new DataView(buffer);
    view.setUint32(32,+pair,true);
    view.setUint32(48,pair?750:0,true);
    view.setUint32(52,750,true);
    if (pair) new Uint8Array(buffer,56).set(payload);
    down.receive(buffer);
    assert.equal(buffer.byteLength,pair ? (['control','ignore'].includes(mode)?56+payload.length:0) : 56);
  }
  if (mode==='fail') assert.equal(config().generation,generation+1);
  else {
    assert.deepEqual(new Uint8Array(track.decoder.chunk.data),payload);
    track.decoder.complete();
    if (mode==='slow') {
      page.advance(109); page.timeout(); await flush();
      assert.equal(writes.length,1);
      assert.ok(page.openFrames>0);
      down.onclose({code:1006});
      release(); await flush();
      assert.equal(page.openFrames,0);
      assert.equal(page.outputVideo.srcObject,null);
      assert.ok(page.sockets.every(socket=>socket.readyState===3));
      assert.ok(!('webVfgHidden' in page.video.dataset));
      return;
    }
    for (const step of [109,9,9]) {page.advance(step);page.timeout();await flush();}
    assert.deepEqual(writes,[166667,175000,183333]);
    assert.equal(page.report().media.transferred,+(mode==='move'));
    assert.equal(page.report().media.queued,0);
  }
  page.video.dispatchEvent(new Event('seeking'));
  session.stop();
  assert.equal(page.openFrames,0);
}
for (const fixed of [false,true]) {
  for (const mode of ['control','ignore','move','fail','slow']) await check(fixed,mode);
}
console.log('Control, ignored transfer, detached payload, failure after transfer, ACK, frame order, slow writer and disconnect cleanup passed.');
