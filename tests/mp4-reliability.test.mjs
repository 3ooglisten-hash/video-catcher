import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {retrySegment,retryDelay,retryAfterMilliseconds} from '../extension/hls-retry.mjs';
import {parsePlaylist,request} from '../extension/hls-core.mjs';
import {assembleHlsMp4,streamHlsMp4} from '../extension/hls-mp4.mjs';
import {inspectMp4File,timelineInspector,packetRecord,recordPacket} from '../extension/mp4-inspection.mjs';
import {Input,BufferSource,MP4,EncodedPacketSink} from '../extension/vendor/mediabunny-1.61.5.mjs';
import {diagnostic} from '../extension/download-utils.mjs';
const root=new URL('./fixtures/mp4/',import.meta.url);
async function fixture(kind='ts'){
 const folder=new URL(kind+'/',root),text=await fs.readFile(new URL('list.m3u8',folder),'utf8');
 return {playlist:parsePlaylist(text,'https://fixture.invalid/list.m3u8?PRIVATE_TOKEN'),fetchImpl:async url=>new Response(await fs.readFile(new URL(new URL(url).pathname.slice(1),folder)))};
}
async function generated(kind='ts'){
 const f=await fixture(kind);let expected;
 const blob=await assembleHlsMp4(f.playlist,{...f,onExpected:e=>expected=e});return {...f,blob,expected};
}
for(const kind of ['ts','fmp4','bframes','hevc','silent','ts-reset','fmp4-reset'])test('read-back inspection passes actual '+kind+' MP4 with preserved packets',async()=>{
 const {blob,expected,playlist}=await generated(kind);
 const result=await inspectMp4File(blob,{expected,playlistDuration:playlist.duration});
 assert.equal(result.status,'passed');assert.equal(result.checkedPackets,expected.reduce((n,t)=>n+t.count,0));assert.equal(result.audioTracks,kind==='silent'?0:1);assert.equal(result.maxGapMs,0);
});
test('truncated metadata, corrupted payload and wrong expected tracks never pass inspection',async()=>{
 const {blob,expected}=await generated();const bytes=new Uint8Array(await blob.arrayBuffer()),broken=bytes.slice();broken[15000]^=64;
 for(const corrupt of [blob.slice(0,-12),new Blob([broken]),new Blob([bytes.subarray(0,16)])])await assert.rejects(inspectMp4File(corrupt,{expected}),e=>e.code==='MP4_CHECK_FAILED');
 await assert.rejects(inspectMp4File(blob,{expected:expected.slice(0,1)}),e=>e.code==='MP4_CHECK_FAILED');
 const changed=structuredClone(expected);changed[0].count++;await assert.rejects(inspectMp4File(blob,{expected:changed}),e=>e.code==='MP4_CHECK_FAILED');
});
test('container box sizes extending outside the file are rejected independently',async()=>{
 const {blob,expected}=await generated();const bytes=new Uint8Array(await blob.arrayBuffer());new DataView(bytes.buffer).setUint32(0,0xfffffffe);
 await assert.rejects(inspectMp4File(new Blob([bytes]),{expected}),e=>e.code==='MP4_CHECK_FAILED');
});
test('duration differences are reported as warnings without relabeling saved data as failed',async()=>{
 const {blob,expected}=await generated();const result=await inspectMp4File(blob,{expected,playlistDuration:30});assert.equal(result.status,'warning');assert.ok(result.warningCodes.includes('DURATION_DIFFERENCE'));
});
test('timeline checks distinguish B-frame reorder, real gaps and bounded extreme reorder',()=>{
 const reordered=timelineInspector();for(const n of [0,3,1,2,6,4,5])reordered.add({timestamp:n*.04,duration:.04});assert.ok(reordered.finish().maxGap<1e-12);
 const gap=timelineInspector();for(const n of [0,.04,1])gap.add({timestamp:n,duration:.04});assert.ok(gap.finish().maxGap>.9);
 const extreme=timelineInspector();for(let i=0;i<2000;i++)extreme.add({timestamp:i,duration:1});extreme.add({timestamp:1,duration:1});assert.equal(extreme.finish().late,true);
});
test('inspection cancellation is respected before and at final progress, without codec APIs',async()=>{
 const {blob,expected}=await generated();const c=new AbortController();c.abort();await assert.rejects(inspectMp4File(blob,{expected,signal:c.signal}),e=>e.name==='AbortError');
 const d=new AbortController();await assert.rejects(inspectMp4File(blob,{expected,signal:d.signal,onProgress:()=>d.abort()}),e=>e.name==='AbortError');
});
for(const code of ['HTTP_408','HTTP_429','HTTP_500','HTTP_502','HTTP_503','HTTP_504','NETWORK_FAILED','NETWORK_TIMEOUT','PAGE_FETCH_FAILED'])test(code+' retries at most twice and succeeds without duplicate output',async()=>{
 let attempts=0;const events=[],waits=[];
 const value=await retrySegment(async()=>{if(++attempts<3)throw Object.assign(new Error('PRIVATE_URL'),{code,safeMessage:'안전한 오류'});return 42;},{onRetry:e=>events.push(e),wait:async ms=>waits.push(ms)});
 assert.equal(value,42);assert.equal(attempts,3);assert.deepEqual(waits,[1000,2500]);assert.deepEqual(events.map(e=>e.retryAttempt),[1,2]);assert.ok(!JSON.stringify(events).includes('PRIVATE'));
});
test('permanent failures, key failures, bad ranges and cancellation are never retried',async()=>{
 for(const code of ['HTTP_401','HTTP_403','HTTP_404','HLS_HTML_RESPONSE','HLS_SIZE_MISMATCH','HLS_KEY_SIZE','HLS_PLAYER_KEY_NOT_READY','HLS_RANGE_RESPONSE','HLS_FILE_WRITE','CANCELED']){
  let attempts=0;await assert.rejects(retrySegment(async()=>{attempts++;throw Object.assign(new Error(),{code,safeMessage:'오류'});},{wait:async()=>{throw Error('must not wait');}}));assert.equal(attempts,1);
 }
});
test('exhaustion retains the original HTTP failure and bounded retry count',async()=>{
 let attempts=0;await assert.rejects(retrySegment(async()=>{attempts++;throw Object.assign(new Error(),{code:'HTTP_503',safeMessage:'오류'});},{wait:async()=>{}}),e=>e.code==='HTTP_503'&&e.retryCount===2);assert.equal(attempts,3);
});
test('Retry-After is respected and a cooldown over 30 seconds is not shortened',async()=>{
 assert.equal(retryAfterMilliseconds('3'),3000);assert.equal(retryAfterMilliseconds('Fri, 01 Jan 2027 00:00:05 GMT',Date.parse('2027-01-01T00:00:00Z')),5000);
 let attempts=0;const waits=[];await retrySegment(async()=>{if(++attempts===1)throw Object.assign(new Error(),{code:'HTTP_429',safeMessage:'오류',retryAfterMs:4000});return true;},{wait:async ms=>waits.push(ms)});assert.deepEqual(waits,[4000]);
 attempts=0;await assert.rejects(retrySegment(async()=>{attempts++;throw Object.assign(new Error(),{code:'HTTP_429',safeMessage:'오류',retryAfterMs:31000});},{wait:async()=>{throw Error('must not wait');}}));assert.equal(attempts,1);
});
test('cancel during backoff immediately rejects and makes no second request',async()=>{
 const c=new AbortController();let attempts=0;const start=performance.now();
 await assert.rejects(retrySegment(async()=>{attempts++;throw new TypeError('network');},{signal:c.signal,onRetry:()=>setTimeout(()=>c.abort(),10)}),e=>e.name==='AbortError');assert.equal(attempts,1);assert.ok(performance.now()-start<500);
 const ended=new AbortController();ended.abort();await assert.rejects(retryDelay(30000,ended.signal),e=>e.name==='AbortError');
});
test('an incomplete declared body retries from zero; successful prior segments are never refetched',async()=>{
 const f=await fixture(),counts=new Map(),events=[];let expected;
 const blob=await assembleHlsMp4(f.playlist,{retryWait:async()=>{},onExpected:e=>expected=e,onProgress:p=>events.push(p),fetchImpl:async url=>{
  const name=new URL(url).pathname,n=(counts.get(name)||0)+1;counts.set(name,n);const response=await f.fetchImpl(url);
  if(name.includes('001')&&n===1){const bytes=new Uint8Array(await response.arrayBuffer());return new Response(bytes.subarray(0,10000),{headers:{'content-length':String(bytes.length)}});}
  return response;
 }});
 assert.deepEqual([...counts.values()],[1,2,1]);assert.equal(events.filter(p=>p.phase==='retry').length,1);
 assert.equal((await inspectMp4File(blob,{expected,playlistDuration:f.playlist.duration})).status,'passed');
});
test('a disconnected body discards partial data and does not duplicate remuxed packets',async()=>{
 const f=await fixture(),counts=new Map();let expected;
 const blob=await assembleHlsMp4(f.playlist,{retryWait:async()=>{},onExpected:e=>expected=e,fetchImpl:async url=>{
  const n=(counts.get(url)||0)+1;counts.set(url,n);
  if(url.includes('001')&&n===1){let sent=false;return new Response(new ReadableStream({pull(c){if(!sent){sent=true;c.enqueue(new Uint8Array(10000));}else c.error(new TypeError('disconnected PRIVATE'));}}));}
  return f.fetchImpl(url);
 }});assert.deepEqual([...counts.values()],[1,2,1]);assert.equal((await inspectMp4File(blob,{expected})).checkedPackets,433);
});
test('permanent late network exhaustion aborts the existing-file transaction',async()=>{
 const f=await fixture();let aborted=false,closed=false;
 await assert.rejects(streamHlsMp4(f.playlist,{retryWait:async()=>{},writable:{async write(){},async close(){closed=true;},async abort(){aborted=true;}},fetchImpl:url=>url.includes('001')?Promise.resolve(new Response('',{status:503})):f.fetchImpl(url)}),e=>e.code==='HTTP_503'&&e.retryCount===2&&e.segmentIndex===2);
 assert.equal(aborted,true);assert.equal(closed,false);
});
test('verification and retry diagnostics accept only bounded vocabulary and numbers',()=>{
 globalThis.chrome={runtime:{getManifest:()=>({version:'1.18.0'})}};
 const r=JSON.parse(diagnostic({kind:'hls'},'MP4_CHECK_FAILED','hls-mp4-to-file',{stage:'mp4-verify',inspectionStatus:'failed',retryTotal:2,checkedPackets:433,maxTimelineGapMs:700,reason:'PRIVATE',expected:[{crc:'PRIVATE'}],retryAfterMs:'PRIVATE',warningCodes:['PRIVATE']}));
 assert.equal(r.inspectionStatus,'failed');assert.equal(r.stage,'mp4-verify');assert.equal(r.retryTotal,2);assert.equal(r.checkedPackets,433);assert.ok(!JSON.stringify(r).includes('PRIVATE'));
});
