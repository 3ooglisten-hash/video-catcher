import test from 'node:test';
import assert from 'node:assert/strict';
import {streamHls} from '../extension/hls-stream.mjs';
import {assemble,loadPlaylist} from '../extension/hls-core.mjs';
const base='https://video.example/';
const ts=(count=100)=>{const bytes=new Uint8Array(188*count).fill(13);for(let i=0;i<bytes.length;i+=188)bytes[i]=0x47;return bytes;};
const playlist={type:'media',init:null,segments:[{url:base+'a.ts'},{url:base+'b.ts'}]};
const sink=()=>({chunks:[],closed:false,aborted:false,async write(v){this.chunks.push(v.slice());},async close(){this.closed=true;},async abort(){this.aborted=true;}});
const response=(bytes,headers={})=>new Response(new ReadableStream({start(controller){for(let offset=0;offset<bytes.length;offset+=113)controller.enqueue(bytes.subarray(offset,offset+113));controller.close();}}),{headers:{'content-type':'image/jpeg',...headers}});

test('TS labeled image/jpeg streams across arbitrary chunk boundaries in playlist order',async()=>{
  const writable=sink(),a=ts(),b=ts(200);b[5]=42;const progress=[];
  const result=await streamHls(playlist,{writable,fetchImpl:async url=>response(url.endsWith('a.ts')?a:b),onProgress:p=>progress.push(p)});
  assert.deepEqual(Buffer.concat(writable.chunks),Buffer.concat([a,b]));assert.equal(result.bytes,a.length+b.length);
  assert.equal(writable.closed,true);assert.equal(writable.aborted,false);assert.equal(progress.at(-1).completed,2);
  assert.ok(writable.chunks.every(chunk=>chunk.length<=8192),'never retains a whole large segment');
});

test('fMP4 init and exact byte ranges retain bytes and order',async()=>{
  const init=Uint8Array.from([0,0,0,8,102,116,121,112]),fragment=Uint8Array.from([0,0,0,8,109,111,111,102]);
  const vod={type:'media',init:{url:base+'init',range:{start:0,end:7}},segments:[{url:base+'fragment',range:{start:8,end:15}}]};
  const writable=sink();const ranges=[];
  await streamHls(vod,{writable,fetchImpl:async(url,options)=>{
    ranges.push(options.headers.Range);const first=url.endsWith('init');
    return new Response(first?init:fragment,{status:206,headers:{'content-type':'text/html','content-range':first?'bytes 0-7/16':'bytes 8-15/16'}});
  }});
  assert.deepEqual(ranges,['bytes=0-7','bytes=8-15']);assert.deepEqual(Buffer.concat(writable.chunks),Buffer.concat([init,fragment]));assert.equal(writable.closed,true);
});

test('buffer and playlist limits remain distinct from direct file storage',async()=>{
  await assert.rejects(assemble(playlist,{maxBytes:188,fetchImpl:async()=>response(ts(2))}),{code:'HLS_SIZE_LIMIT'});
  await assert.rejects(loadPlaylist(base+'vod.m3u8',null,async()=>new Response('#EXTM3U',{headers:{'content-length':String(2*1024*1024+1)}})),{code:'HLS_PLAYLIST_SIZE_LIMIT',stage:'playlist-fetch'});
  const writable=sink();await streamHls(playlist,{writable,fetchImpl:async()=>response(ts(2))});assert.equal(writable.closed,true);
});

test('HTTP, HTML, real JPEG, truncated TS and incorrect lengths abort without commit',async()=>{
  const cases=[
    [()=>new Response('Forbidden',{status:403}),'HTTP_403'],
    [()=>response(new TextEncoder().encode('<html>private error</html>')),'HLS_HTML_RESPONSE'],
    [()=>response(Uint8Array.from([255,216,255,224,0,1,2,3])),'HLS_TS_FORMAT'],
    [()=>response(ts().subarray(0,18799)),'HLS_TS_FORMAT'],
    [()=>response(ts(),{'content-length':'99999'}),'HLS_SIZE_MISMATCH']
  ];
  for(const [bad,code] of cases) {
    let calls=0;const writable=sink();
    await assert.rejects(streamHls(playlist,{writable,fetchImpl:async()=>++calls===1?response(ts()):bad()}),error=>{
      assert.equal(error.code,code);assert.equal(error.segmentIndex,2);assert.equal(error.segmentCount,2);assert.equal(error.stage,'segment-fetch');assert.ok(error.bytesReceived>=18800);return true;
    });
    assert.equal(writable.closed,false);assert.equal(writable.aborted,true);
  }
});

test('cancellation aborts the reader and file, and write failures have a safe disk error',async()=>{
  const controller=new AbortController(),writable=sink();let canceled=false;
  const body=new ReadableStream({start(c){c.enqueue(ts());},cancel(){canceled=true;}});
  await assert.rejects(streamHls(playlist,{writable,signal:controller.signal,fetchImpl:async()=>new Response(body),onProgress:()=>controller.abort()}),{code:'CANCELED'});
  assert.equal(canceled,true);assert.equal(writable.closed,false);assert.equal(writable.aborted,true);
  const disk=sink();disk.write=async()=>{throw new Error('private path C:/some/file');};
  await assert.rejects(streamHls(playlist,{writable:disk,fetchImpl:async()=>response(ts())}),error=>{assert.equal(error.code,'HLS_FILE_WRITE');assert.equal(error.stage,'file-write');assert.equal(error.message.includes('private'),false);return true;});
  assert.equal(disk.closed,false);assert.equal(disk.aborted,true);
});
