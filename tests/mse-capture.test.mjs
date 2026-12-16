import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
const source = await fs.readFile(new URL('../extension/mse-capture.js', import.meta.url), 'utf8');
function fixture(cap = 64, overrides = {}) {
  class SourceBuffer { appendBuffer() {} changeType() {} }
  class MediaSource { constructor() { this.readyState = 'open'; } addSourceBuffer() { return new SourceBuffer(); } }
  let id = 0; const blobs = new Map();
  const context = {ArrayBuffer, Uint8Array, DataView, Blob, SourceBuffer, MediaSource, setTimeout: () => 0, addEventListener: () => {},
    URL: {createObjectURL(blob) { const url = `blob:test/${++id}`; blobs.set(url, blob); return url; }, revokeObjectURL(url) { blobs.delete(url); }}};
  Object.assign(context,overrides);
  vm.runInNewContext(source.replace('256 * 1024 ** 2', String(cap)), context);
  return {api: context.__videoCatcherMSE, MediaSource, blobs, URL:context.URL};
}
const init = n => { const bytes = new Uint8Array(24); new DataView(bytes.buffer).setUint32(0, 24); bytes.set([109, 111, 111, 118], 4); bytes[8] = n; return bytes; };
test('initialization-only records stay below the memory cap', () => {
  const {api, MediaSource} = fixture(), sb = new MediaSource().addSourceBuffer('video/mp4');
  for (let i = 0; i < 4; i++) sb.appendBuffer(init(i));
  assert.equal(api.list()[0].bytes, 48); assert.equal(api.list()[0].truncated, true);
});
test('incoming chunks evict closed sources before truncating live capture', () => {
  const {api, MediaSource} = fixture(), old = new MediaSource(), oldBuffer = old.addSourceBuffer('video/mp4');
  oldBuffer.appendBuffer(init(0)); oldBuffer.appendBuffer(new Uint8Array(8)); old.readyState = 'closed';
  const current = new MediaSource(), sb = current.addSourceBuffer('video/mp4'); sb.appendBuffer(init(1)); sb.appendBuffer(new Uint8Array(16));
  assert.equal(api.list().length, 1); assert.equal(api.list()[0].bytes, 40); assert.equal(api.list()[0].truncated, false);
  oldBuffer.appendBuffer(new Uint8Array(8)); assert.equal(api.list().length, 1);
});
test('active capture slots remain bounded', () => {
  const {api, MediaSource} = fixture(4096);
  for (let i = 0; i < 20; i++) new MediaSource().addSourceBuffer('video/mp4').appendBuffer(init(i));
  assert.equal(api.list().length, 12);
});
test('quality changes export every generation with its original MIME and prohibit remux pairing', () => {
  const {api, MediaSource} = fixture(4096), sb = new MediaSource().addSourceBuffer('video/mp4;codecs="avc1"');
  sb.appendBuffer(init(1)); sb.appendBuffer(new Uint8Array(8)); sb.changeType('video/mp4;codecs="hvc1"');
  sb.appendBuffer(init(2)); sb.appendBuffer(new Uint8Array(16));
  const result = api.export(api.list()[0].id);
  assert.equal(result.rawOnly, true); assert.equal(result.tracks.length, 2);
  assert.equal(result.tracks[0].mime, 'video/mp4;codecs="avc1"'); assert.equal(result.tracks[1].mime, 'video/mp4;codecs="hvc1"');
});
test('clear frees media, retains live initialization and resumes recording', () => {
  const {api, MediaSource} = fixture(), sb = new MediaSource().addSourceBuffer('video/mp4');
  sb.appendBuffer(init(0)); sb.appendBuffer(new Uint8Array(48));
  const id = api.list()[0].id; assert.equal(api.list()[0].truncated, true);
  api.clear(id); assert.equal(api.list()[0].bytes, 24); assert.equal(api.list()[0].truncated, false);
  sb.appendBuffer(new Uint8Array(16)); assert.equal(api.export(id).tracks[0].bytes, 40);
});
test('protected initialization cannot be exported', () => {
  const {api, MediaSource} = fixture(), sb = new MediaSource().addSourceBuffer('video/mp4'), bytes = init(0);
  bytes.set([112, 115, 115, 104], 12); sb.appendBuffer(bytes); sb.appendBuffer(new Uint8Array(8));
  assert.equal(api.export(api.list()[0].id).code, 'MSE_PROTECTED');
});

test('range players use exact item origins, respect data saver and clean up on fallback', () => {
  function start(origin, saveData=false, duration=360) {
    const frames=new Set();
    const video=Object.assign(new EventTarget(), {duration, buffered:{length:1,start:()=>0,end:()=>5},
      pause(){this.paused=true;}, currentTime:0});
    const window={};
    const context={window,top:window,location:new URL(origin+'/?_Action=items&items_id=1'),
      document:{querySelectorAll:()=>[video],body:{append:f=>frames.add(f)},
        createElement:()=>({isConnected:true,setAttribute(){},remove(){frames.delete(this);}})},
      performance,URLSearchParams,AbortController,clearTimeout,navigator:{connection:{saveData}}};
    const {api,MediaSource,URL:urls}=fixture(4096,context);
    const ms=new MediaSource();
    ms.sourceBuffers=[];
    video.currentSrc=urls.createObjectURL(ms);
    ms.addSourceBuffer('video/mp4').appendBuffer(init(1));
    const id=api.list()[0].id;
    const result=api.readAhead(id,'test','start');
    assert.equal(result.helpers,frames.size);
    api.readAhead(id,'test','single');
    assert.equal(frames.size,0);
    api.readAhead(id,'test','cancel');
    return result.helpers;
  }
  const origin='https://yasyadong05.tv';
  assert.equal(start(origin),2);
  assert.equal(start('https://yasyadong04.tv'),2);
  assert.equal(start(origin+'.example.org'),0);
  assert.equal(start(origin,true),0);
  assert.equal(start(origin,false,179),0);
});

function adaptiveFixture(action='start') {
  let now=0, position=5;
  const frames=new Set(), origin='https://yasyadong05.tv';
  const url=new URL(origin+'/?_Action=items&items_id=1');
  const video=Object.assign(new EventTarget(), {duration:3600, buffered:{length:1,start:()=>0,end:()=>position},
    pause(){this.paused=true;}, currentTime:0});
  const window={};
  const document={querySelectorAll:()=>[video],body:{append:f=>frames.add(f)},createElement(){
    const player={currentSrc:'blob:fixture',duration:video.duration,buffered:{length:1}};
    const frame={isConnected:true,setAttribute(){},remove(){frames.delete(this);this.isConnected=false;},
      contentDocument:{URL:url.href,querySelector:()=>player,querySelectorAll:()=>[player]}};
    frame.contentWindow={__videoCatcherMSE:{
      list:()=>[{id:1}],recordableUrl:()=>player.currentSrc,
      readAhead(id,token,action,range){
        if(frame.failed)throw Error('interrupted');
        frame.end=(frame.end??range.start)+frame.increment;
        frame.range=range;
        return {end:frame.end,bytes:100};
      }
    }};
    frame.increment=1;
    return frame;
  }};
  const {api,MediaSource,URL:urls}=fixture(4096,{window,top:window,location:url,document,
    performance:{now:()=>now},URLSearchParams,AbortController,clearTimeout,navigator:{}});
  const ms=new MediaSource();
  ms.sourceBuffers=[];
  video.currentSrc=urls.createObjectURL(ms);
  ms.addSourceBuffer('video/mp4').appendBuffer(init(0));
  const id=api.list()[0].id;
  const call=cmd=>api.readAhead(id,'adaptive',cmd);
  const start=call(action);
  return {frames,start,call,tick(ms,increment){
    position+=increment;
    now+=ms;
    for(const frame of frames) frame.increment=increment;
    return call('poll');
  }};
}

test('throughput probes grow from three to six and restore original thirds on demand',()=>{
  const {frames,start,call,tick}=adaptiveFixture();
  assert.equal(start.helpers,2);
  assert.equal(tick(6000,50).helpers,3);
  tick(2100,20);
  assert.equal(tick(6100,55).helpers,4);
  tick(2100,20);
  assert.equal(tick(6100,55).helpers,5);
  tick(2100,20);
  assert.equal(tick(6100,55).helpers,5);
  const ranges=[...frames].map(f=>f.range).sort((a,b)=>a.start-b.start);
  for(let i=1;i<ranges.length;i++)assert.equal(ranges[i-1].stop-ranges[i].start,16);
  call('legacy');
  assert.equal(tick(100,1).helpers,2);
  assert.deepEqual([...frames].map(f=>f.range.stop),[2408,3600]);
  assert.equal(tick(6100,55).helpers,2);
  call('cancel');
  assert.equal(frames.size,0);
});

test('slow probes roll back and a failed helper alone gets one retry',()=>{
  const {frames,tick,call}=adaptiveFixture();
  tick(6000,60);
  tick(2200,10);
  assert.equal(tick(6200,15).helpers,2);
  assert.equal(tick(6100,60).helpers,2);
  const [failed,healthy]=frames;
  failed.failed=true;
  const retry=tick(500,4);
  assert.equal(retry.retries,1);
  assert.equal(frames.has(healthy),true);
  assert.equal(frames.has(failed),false);
  [...frames].find(f=>f!==healthy).failed=true;
  assert.equal(tick(500,4).helpers,0);
  assert.equal(frames.size,0);
  call('cancel');
});

test('manual modes bypass adaptive scheduling',()=>{
  for(const [mode,count] of [['classic',2],['fast',2],['solo',0]]){
    const {tick,call}=adaptiveFixture(mode);
    const result=tick(7000,55);
    assert.equal(result.helpers,count);
    assert.equal(result.active,count+1);
    assert.equal(result.adaptive,false);
    call('cancel');
  }
});

test('tail export requires 99% and an explicit finish, normal playback may still complete',()=>{
  const {tick,call}=adaptiveFixture('solo');
  assert.equal(tick(100,3558).canSaveTail,false);
  assert.equal(call('tail').tracks,undefined);
  assert.equal(tick(200,1).canSaveTail,true);
  assert.equal(call('poll').tracks,undefined);
  const partial=call('tail');
  assert.equal(partial.partialEnd,3564);
  assert.equal(partial.tracks.length,1);
  const normal=adaptiveFixture('solo');
  normal.tick(300,3560);
  const full=normal.tick(300,35);
  assert.equal(full.partialEnd,undefined);
  assert.equal(full.tracks.length,1);
});

test('99% aggregate with a missing middle is never eligible for tail export',()=>{
  const {frames,call,tick}=adaptiveFixture('classic');
  const [middle,last]=frames;
  middle.end=2400;
  last.end=3590;
  middle.increment=last.increment=0;
  const state=tick(100,1203);
  assert.ok(state.end>=3564);
  assert.equal(state.canSaveTail,false);
  assert.equal(call('tail').groups,undefined);
  call('cancel');
});

test('a failed extra player leaves the three original ranges running',()=>{
  const {frames,tick,call}=adaptiveFixture();
  const original=[...frames];
  assert.equal(tick(6100,50).helpers,3);
  const extra=[...frames].find(f=>!original.includes(f));
  extra.failed=true;
  assert.equal(tick(500,1).helpers,2);
  assert.ok(original.every(frame=>frames.has(frame)));
  assert.equal(tick(6000,55).helpers,2);
  call('cancel');
});
