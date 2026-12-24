import { createReadStream, readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';

const base='build/midpoint/'+process.argv[2]+'/';
const read=file=>JSON.parse(readFileSync(base+file,'utf8'));
const sides=['J','V'].map(side=>{
  const run=read(side+'.json');
  const dir=base+side+'/';
  mkdirSync(dir,{recursive:true});
  copyFileSync(base+side+'.json',dir+'run.json');
  copyFileSync(base+side+'.csv',dir+'present.csv');
  copyFileSync(base+'restored.txt',dir+'restored.txt');
  return {side,run,dir,media:[],main:[],flow:[],headers:[],watchers:[],tasks:[],replies:[],reads:[],receives:[]};
});
const lines=()=>createInterface({input:createReadStream(base+'pause-trace.json'),crlfDelay:Infinity});
const marks=[],threads=new Map(),net=new Map();
const parse=line=>JSON.parse(line.split('],"metadata":')[0].replace(/,$/,''));
for await (const line of lines()) {
  if (!line.startsWith('{"args":')) continue;
  if (!line.includes('webvfg-display-clock') && !line.includes('WEBSOCKET_SENT_FRAME_HEADER') && !line.includes('"thread_name"')) continue;
  const e=parse(line);
  const id=e.pid+'/'+e.tid;
  if (e.name==='webvfg-display-clock') marks.push(e);
  if (e.name==='thread_name') threads.set(id,e.args.name);
  if (e.name==='WEBSOCKET_SENT_FRAME_HEADER' && e.args.params.payload_length>=64000) net.set(id,(net.get(id)??0)+1);
}
marks.sort((a,b)=>a.ts-b.ts);
assert.equal(marks.length,2);
assert.equal(net.size,1);
const [network]=net.keys();
for (const [i,s] of sides.entries()) {
  s.mark=marks[i];
  s.renderer=s.mark.pid+'/'+s.mark.tid;
  assert.equal(threads.get(s.renderer),'CrRendererMain');
  assert.ok(Math.abs(s.run.fromQpc-s.mark.ts/1000)<300);
  s.from=s.mark.ts-160000;
  s.to=s.run.untilQpc*1000+150000;
  console.log(s.side,s.from,s.to,s.renderer,network,net.get(network));
}
const gc=/gc|sweep|scavenge|garbage|markcompact/i;
for await (const line of lines()) {
  if (!line.startsWith('{"args":')) continue;
  const e=parse(line);
  const s=sides.find(x=>x.from<=e.ts && e.ts<x.to);
  if (!s) continue;
  const thread=e.pid+'/'+e.tid, main=thread===s.renderer;
  if (e.cat==='blink.user_timing' && e.name==='webvfg-display-clock' ||
    (e.pid===s.mark.pid || e.pid===s.run.gpuPid) && /media|gpu/.test(e.cat) && ['X','I'].includes(e.ph)) s.media.push(e);
  if (e.cat.includes('toplevel.flow') && (e.ph==='s' || e.ph==='f') &&
      (main || thread===network || e.ph==='s' && (e.pid===s.mark.pid || network.startsWith(e.pid+'/')))) {
    s.flow.push([e.pid,e.tid,e.ts,e.ph,e.id2?.local??e.id]);
  }
  if (!main && thread!==network) continue;
  if (!main && e.name==='WEBSOCKET_RECV_FRAME_HEADER') {
    const {payload_length,source_start_time,opcode,final}=e.args.params;
    s.replies.push([e.ts,payload_length,source_start_time,opcode,final]);
  }
  if (!main && e.name==='SOCKET_BYTES_RECEIVED') {
    s.reads.push([e.ts,e.args.params.byte_count,e.args.params.source_start_time]);
  }
  if (main && e.name==='WebSocketReceive') s.receives.push([e.ts,e.args.data.dataLength,e.args.data.identifier]);
  if (e.name==='WEBSOCKET_SENT_FRAME_HEADER') {
    const {opcode,final,payload_length}=e.args.params;
    s.headers.push([e.ts,opcode,final,payload_length,e.id2?.local]);
  }
  if (e.name==='SimpleWatcher::OnHandleReady') {
    const tag=e.args.chrome_mojo_event_info?.watcher_notify_interface_tag;
    if (tag?.includes('websocket')) s.watchers.push([e.ts,e.dur,main,tag]);
  }
  if (e.name==='ThreadControllerImpl::RunTask') s.tasks.push([e.ts,e.dur,main,e.tdur,e.args?.src_func,e.args?.src_file]);
  if (!main && e.name==='IOHandler::OnIOCompleted') s.tasks.push([e.ts,e.dur,false,e.tdur,e.name]);
  if (main && (gc.test(e.name) || e.name==='WebSocketSend' || e.ph==='X' && e.dur>=100)) {
    s.main.push([e.ts,e.dur,e.name,e.tdur,e.ph,e.name==='WebSocketSend' ? e.args.data.dataLength :
      gc.test(e.name) && (e.dur>=500 || /^V8\.GC(IncrementalMarkingStart|EnsureMinimumRemainingAllocationLimit|UpdateAllocationLimits|_Heap_Stats|TraceGCNVP)$/.test(e.name)) ? e.args : e.args?.data?.functionName]);
  }
}
for (const {dir,media,mark,renderer,main,flow,headers,watchers,tasks,replies,reads,receives} of sides) {
  writeFileSync(dir+'mse-trace.json',JSON.stringify({traceEvents:media}));
  writeFileSync(dir+'pause-events.json',JSON.stringify({mark,renderer,network,main,flow,headers,watchers,tasks,replies,reads,receives}));
  console.log(dir,media.length,main.length,flow.length,headers.length,watchers.length,tasks.length);
}
