import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {nativeFixture} from '../native-host-fixture.mjs';
const root='build/midpoint/reference/', dir=resolve(root,'pixels-'+Date.now());
mkdirSync(dir);
const ffmpeg='build/sdk-cache/ffmpeg/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe';
const width=3840,height=2160,bytes=width*height*1.5;
function run(args,count) {
  const child=spawnSync(ffmpeg,['-hide_banner','-loglevel','error',...args,'-pix_fmt','nv12','-f','rawvideo','-'],
    {windowsHide:true,maxBuffer:bytes*(count+1)});
  assert.equal(child.status,0,child.error?.message??child.stderr.toString());
  assert.equal(child.stdout.length,bytes*count);
  return child.stdout;
}
const source=run(['-ss','10','-i','build/4K60FPS.mp4','-frames:v','21'],21);
const event=(s,k)=>once(s,k,{signal:AbortSignal.timeout(20000)});
const types=data=>{
  const list=[];
  for (let i=2;i<data.length-1;i++) if (data[i]===1 && !data[i-1] && !data[i-2]) list.push((data[i+1]>>1)&63);
  return list;
};
async function test(mode) {
  const out=resolve(dir,mode+'.nv12');
  const {host,closed,rpc,socket}=await nativeFixture({WEBVFG_HEVC_REFERENCE:out,WEBVFG_TEST_UPLOAD:'registered'},
    resolve(process.argv[2]??(root+'build/native-player/Release/webvfg-native-host.exe')));
  let up,down;
  const frames=[],records=[];
  try {
    const session=await rpc('start',{width,height});
    assert.equal(session.error,undefined,session.error);
    up=socket(session.port,'frames',session.directTicket); await event(up,'open');
    down=socket(session.outputPort,'output',session.outputTicket); await event(down,'open');
    const configured=event(down,'message');
    const enable=mode==='keep';
    up.send(JSON.stringify({type:'configure',generation:1,width,height,output:'midpoint-v1',...(enable&&{gapReferenceV1:true})}));
    const config=JSON.parse((await configured)[0].data);
    assert.ok(config.annexB && config.gapReferenceV1===enable && config.pixelFormat==='hevc-midpoint-v1');
    // Discontinuity resets VFG even on a retained reference. A second reset
    // invalidates the reference even if the next input asks to reuse it.
    for (const [index,kind] of [[0,'reset'],[1,'key'],[2,'p'],[4,'reset'],[5,'keep'],[6,'p'],[9,'reset'],[10,'key'],
      [11,'p'],[13,'reset'],[15,'reset'],[16,'blocked'],[17,'p'],[19,'reset'],[20,'keep'],[20,'flush']]) {
      const reset=kind==='reset', keep=enable && ['keep','blocked'].includes(kind);
      const header=Buffer.alloc(12),pts=(kind==='flush'?21:index)/60;
      header.writeUInt32LE(2|+reset|(keep?1024:0)); header.writeDoubleLE(pts,4);
      const ack=event(up,'message'),reply=event(down,'message');
      up.send(Buffer.concat([header,source.subarray(index*bytes,(index+1)*bytes)]));
      assert.equal(JSON.parse((await ack)[0].data).accepted,pts);
      const data=Buffer.from((await reply)[0].data);
      assert.equal(data.readUInt32LE(32),+!reset);
      assert.equal(data.length===56,reset);
      if (reset || kind==='flush') continue;
      const frame=data.subarray(56),nal=types(frame),key=nal.includes(19)||nal.includes(20);
      assert.equal(key,kind==='key'||kind==='blocked'||(kind==='keep'&&!enable),kind+' '+nal);
      if (key) assert.ok([32,33,34].every(k=>nal.includes(k)));
      frames.push(frame); records.push({index,kind,nal,key,size:frame.length});
    }
    const invalid=Buffer.alloc(bytes+12);invalid.writeUInt32LE(1024|2|+enable);
    let accepted=false;
    up.addEventListener('message',()=>{accepted=true;});
    const failure=event(down,'message'),close=event(down,'close');
    up.send(invalid);
    assert.equal(JSON.parse((await failure)[0].data).errorCode,'invalid_frame');
    assert.equal((await close)[0].code,1011); assert.ok(!accepted);
    await rpc('stop',{sessionId:session.sessionId});
  } finally {up?.close();down?.close();host.stdin.end();await closed;}
  const reference=readFileSync(out).subarray(0,bytes*frames.length);
  assert.equal(reference.length,bytes*frames.length);
  for (const [i,r] of records.entries()) {
    if (!r.key) continue;
    const file=resolve(dir,mode+'-'+i+'.hevc');
    writeFileSync(file,Buffer.concat(frames.slice(i)));
    const decoded=run(['-xerror','-i',file,'-fps_mode','passthrough'],frames.length-i);
    assert.ok(decoded.equals(reference.subarray(bytes*i)),'Decoded NV12 mismatch at restart '+i);
  }
  writeFileSync(resolve(dir,mode+'.json'),JSON.stringify(records));
  console.log(mode,records.map(r=>r.key?'I':'P').join(''),reference.length,dir);
  return reference;
}
const control=await test('control'),keep=await test('keep');
assert.ok(control.equals(keep),'VFG reference changed');
console.log('4K NV12 matches before encoding, after decoding, and after fresh decoder restarts.');
