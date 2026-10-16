import test from 'node:test';
import assert from 'node:assert/strict';
import {captureContext,contextHeaders,exactURLPattern} from '../extension/request-context.mjs';
import {transferFile} from '../extension/file-core.mjs';

test('routing context captures only Referer and Origin and never crosses origins',()=>{
  const context=captureContext([{name:'Referer',value:'https://player.example/watch'},{name:'Origin',value:'https://player.example'},
    {name:'Cookie',value:'secret-cookie'},{name:'Authorization',value:'secret-auth'},{name:'Range',value:'bytes=0-2'}], 'https://cdn.example/video.mp4');
  assert.equal(JSON.stringify(context).includes('secret'),false);
  assert.equal(contextHeaders(context,'https://cdn.example/video.mp4').length,2);
  assert.deepEqual(contextHeaders(context,'https://other.example/video.mp4'),[]);
  assert.deepEqual(contextHeaders(context,'https://cdn.example:444/video.mp4'),[]);
  assert.deepEqual(contextHeaders(captureContext([],'https://cdn.example/v'), 'https://cdn.example/v'),[
    {header:'referer',operation:'remove'},{header:'origin',operation:'remove'}]);
  const url='https://cdn.example/v.mp4?sig=a+b%3D&key=a.b';
  const pattern=new RegExp(exactURLPattern(url));
  assert.ok(pattern.test(url));assert.equal(pattern.test(url+'extra'),false);assert.equal(pattern.test(url.replace('a.b','axb')),false);
});

function sink() {
  return {writes:[],closed:false,aborted:false,
    async write(value){this.writes.push(value)},async close(){this.closed=true},async abort(){this.aborted=true}};
}
const data=Uint8Array.from([26,69,223,163,10,20,30,40]);
const response=(body=data,headers={})=>new Response(body,{headers:{'content-type':'video/webm',...headers}});
test('streaming avoids the buffer size cap and commits only complete files',async()=>{
  const writable=sink(), progress=[];
  const result=await transferFile('https://cdn.example/v',{writable,maxBytes:1,onProgress:p=>progress.push(p),fetchImpl:async()=>response(data,{'content-length':String(data.length)})});
  assert.equal(result.blob,null);assert.equal(result.bytes,data.length);assert.equal(writable.closed,true);assert.equal(writable.aborted,false);
  assert.deepEqual(Buffer.concat(writable.writes),Buffer.from(data));assert.equal(progress.at(-1).bytes,data.length);
});
test('buffer fallback returns original bytes and enforces its memory cap',async()=>{
  const result=await transferFile('https://cdn.example/v',{fetchImpl:async()=>response()});
  assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()),data);
  await assert.rejects(transferFile('https://cdn.example/v',{maxBytes:3,fetchImpl:async()=>response()}),{code:'BUFFER_LIMIT'});
});
test('HTTP errors, HTML, playlists and partial files never commit the output',async()=>{
  const cases=[
    [()=>new Response('Forbidden',{status:403}),'HTTP_403'],
    [()=>response('<html>Login</html>'),'NOT_VIDEO'],
    [()=>response('login',{'content-type':'text/html'}),'NOT_VIDEO'],
    [()=>response('#EXTM3U\n#EXT-X-ENDLIST'),'PLAYLIST_AS_FILE'],
    [()=>new Response(data,{status:206,headers:{'content-range':'bytes 0-7/999'}}),'PARTIAL_RESPONSE'],
    [()=>response(data,{'content-length':'99'}),'SIZE_MISMATCH']
  ];
  for(const [fetchImpl,code] of cases){const writable=sink();await assert.rejects(transferFile('https://cdn.example/v',{fetchImpl,writable}),{code});assert.equal(writable.closed,false);assert.equal(writable.aborted,true);}
});
test('cancellation after the first chunk aborts instead of committing a partial file',async()=>{
  const controller=new AbortController(),writable=sink();
  const body=new ReadableStream({start(c){c.enqueue(data);},cancel(){}});
  await assert.rejects(transferFile('https://cdn.example/v',{signal:controller.signal,writable,fetchImpl:async()=>response(body),onProgress:({bytes})=>{if(bytes)controller.abort()}}),{name:'AbortError'});
  assert.equal(writable.aborted,true);assert.equal(writable.closed,false);
});
test('a disconnected stream aborts the file and keeps the error visible',async()=>{
  const writable=sink();
  const body=new ReadableStream({start(c){c.enqueue(data);},pull(c){c.error(new Error('disconnected'))}});
  await assert.rejects(transferFile('https://cdn.example/v',{writable,fetchImpl:async()=>response(body)}),/disconnected/);
  assert.equal(writable.aborted,true);assert.equal(writable.closed,false);
});
