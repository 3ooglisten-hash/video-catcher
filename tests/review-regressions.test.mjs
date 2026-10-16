import test from 'node:test';
import assert from 'node:assert/strict';
import {transferFile} from '../extension/file-core.mjs';
import {bodyKind,responseLength,idleNetwork} from '../extension/response-check.mjs';
import {streamHls} from '../extension/hls-stream.mjs';
import {assemble} from '../extension/hls-core.mjs';
import {createHlsFetch} from '../extension/hls-request.mjs';
import {diagnostic} from '../extension/download-utils.mjs';
import {resolveSource} from '../extension/source-routing.mjs';
const url='https://fixture.example.com/video';
const sink=()=>({chunks:[],closed:false,aborted:false,async write(b){this.chunks.push(b.slice());},async close(){this.closed=true;},async abort(){this.aborted=true;}});
const chunks=(text,headers={})=>new Response(new ReadableStream({start(c){for(const b of new TextEncoder().encode(text))c.enqueue(Uint8Array.of(b));c.close();}}),{headers});
const ts=()=>{const b=new Uint8Array(188*100);for(let i=0;i<b.length;i+=188)b[i]=71;return b;};

test('HTML BOM/comments and JSON split at every byte abort without commit',async()=>{
 for(const body of ['<html>login</html>','\ufeff \n<!-- pre --><HTML>login</HTML>','{"error":"login"}','["error"]']){
  const writable=sink();await assert.rejects(transferFile(url,{writable,fetchImpl:async()=>chunks(body)}),{code:'NOT_VIDEO'});assert.equal(writable.closed,false);assert.equal(writable.aborted,true);assert.equal(writable.chunks.length,0);
 }
});
test('known MP4/WebM bytes survive incorrect HTML MIME and image is not a video signature',async()=>{
 for(const b of [Uint8Array.from([0,0,0,8,102,116,121,112]),Uint8Array.from([26,69,223,163,0,1])]){
  const result=await transferFile(url,{fetchImpl:async()=>new Response(b,{headers:{'content-type':'text/html'}})});assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()),b);
 }
 assert.notEqual(bodyKind(new TextEncoder().encode('RIFFxxxxWEBPxxxx')),'media');
});
test('206 without Content-Length still enforces exact range and preserves sink on short/long bodies',async()=>{
 for(const length of [3,101]){const writable=sink();await assert.rejects(transferFile(url,{writable,fetchImpl:async()=>new Response(new Uint8Array(length).fill(42),{status:206,headers:{'content-range':'bytes 0-99/100'}})}),{code:'SIZE_MISMATCH'});assert.equal(writable.closed,false);assert.equal(writable.aborted,true);}
 const headers={'content-range':'bytes 0-99/100'};assert.equal(responseLength(new Response(null,{status:206,headers}),{wholeFile:true}),100);
});
test('encoded lengths, invalid/unsafe ranges, contradictions and unknown totals are explicit',()=>{
 assert.equal(responseLength(new Response('abc',{headers:{'content-encoding':'gzip','content-length':'1'}}),{wholeFile:true}),null);
 for(const range of ['bytes 1-99/100','bytes 0-99/*','bytes 0-99/99','bytes 0-999999999999999999999/100'])assert.throws(()=>responseLength(new Response(null,{status:206,headers:{'content-range':range}}),{wholeFile:true}),{code:'PARTIAL_RESPONSE'});
 assert.throws(()=>responseLength(new Response(null,{status:206,headers:{'content-range':'bytes 0-99/100','content-length':'3'}}),{wholeFile:true}),{code:'SIZE_MISMATCH'});
 assert.throws(()=>responseLength(new Response(null,{status:206,headers:{'content-range':'bytes 0-99/100','content-encoding':'gzip'}}),{wholeFile:true}),{code:'PARTIAL_RESPONSE'});
});
test('cancellation immediately before close and close failure cannot claim completion',async()=>{
 const controller=new AbortController(),writable=sink();await assert.rejects(transferFile(url,{signal:controller.signal,writable,fetchImpl:async()=>new Response('binary'),onProgress:p=>{if(p.phase==='commit')controller.abort();}}),{name:'AbortError'});assert.equal(writable.closed,false);assert.equal(writable.aborted,true);
 const disk=sink();disk.close=async()=>{throw new DOMException('private path','QuotaExceededError');};await assert.rejects(transferFile(url,{writable:disk,fetchImpl:async()=>new Response('binary')}),{name:'QuotaExceededError',stage:'file-commit'});assert.equal(disk.aborted,true);
});
test('network idle timeout resets between waits and excludes consumer/disk time',async()=>{
 const network=idleNetwork(undefined,40);try{for(let i=0;i<3;i++){assert.equal(await network.wait(()=>new Promise(r=>setTimeout(()=>r(i),10))),i);await new Promise(r=>setTimeout(r,50));}await assert.rejects(network.wait(()=>new Promise(()=>{})),{name:'TimeoutError'});}finally{network.dispose();}
});
test('per-piece 403/HTML failures never switch transport without an explicit page retry',async()=>{
 for(const buffered of [false,true])for(const failure of ['403','html']){
  let direct=0,page=0;const bytes=ts(),playlist={type:'media',init:null,segments:[{url:url+'/a'},{url:url+'/b'}]};
  const fetchImpl=createHlsFetch({allowedOrigins:()=>['https://fixture.example.com'],directFetch:async target=>{direct++;return target.endsWith('/a')?new Response(bytes):failure==='403'?new Response('deny',{status:403}):chunks('<html>deny</html>');},pageFetch:async()=>{page++;return new Response(bytes);}});
  const writable=sink();
  if(buffered)await assert.rejects(assemble(playlist,{fetchImpl}),{code:failure==='403'?'HTTP_403':'HLS_HTML_RESPONSE'});
  else await assert.rejects(streamHls(playlist,{fetchImpl,writable}),{code:failure==='403'?'HTTP_403':'HLS_HTML_RESPONSE'});
  assert.equal(direct,2);assert.equal(page,0);if(!buffered){assert.equal(writable.closed,false);assert.equal(writable.aborted,true);}
 }
});
test('fMP4 page retry is explicit, retains ranges, and a page denial is not repeated',async()=>{
 const init=Uint8Array.from([0,0,0,8,102,116,121,112]),part=Uint8Array.from([0,0,0,8,109,111,111,102]);
 const playlist={type:'media',init:{url:url+'/init',range:{start:0,end:7}},segments:[{url:url+'/part',range:{start:8,end:15}}]};const ranges=[];
 const fetchImpl=createHlsFetch({getMode:()=> 'original-page',allowedOrigins:()=>['https://fixture.example.com'],directFetch:async()=>{throw Error('direct path must not run');},pageFetch:async(target,o)=>{ranges.push(o.headers.Range);assert.equal(o.credentials,'same-origin');return new Response(target.endsWith('init')?init:part,{status:206,headers:{'content-range':target.endsWith('init')?'bytes 0-7/16':'bytes 8-15/16'}});}});
 const writable=sink();await streamHls(playlist,{writable,fetchImpl});assert.deepEqual(Buffer.concat(writable.chunks),Buffer.concat([init,part]));assert.deepEqual(ranges,['bytes=0-7','bytes=8-15']);
 let retries=0;const denied=createHlsFetch({getMode:()=> 'original-page',allowedOrigins:()=>['https://fixture.example.com'],directFetch:async()=>{throw Error('direct path must not run');},pageFetch:async()=>{retries++;return new Response('deny',{status:403});}});await assert.rejects(denied(url),{code:'HTTP_403'});assert.equal(retries,1);
});
test('late network failure after valid prefix aborts without original-page retry or commit',async()=>{
 let pulls=0,retries=0;const writable=sink(),body=new ReadableStream({pull(c){if(pulls++===0)c.enqueue(ts());else c.error(new TypeError('private URL'));}},{highWaterMark:0});
 const fetchImpl=createHlsFetch({directFetch:async()=>new Response(body),pageFetch:async()=>{retries++;return new Response(ts());}});
 await assert.rejects(streamHls({type:'media',segments:[{url}]},{writable,fetchImpl}));assert.equal(retries,0);assert.equal(writable.closed,false);assert.equal(writable.aborted,true);
});
test('diagnostic allowlist excludes nested secrets, raw hostnames, reason, paths, unknown codes',()=>{
 globalThis.chrome={runtime:{getManifest:()=>({version:'1.10.0'})}};const secret='private-secret-987';
 const report=diagnostic({url:'https://'+secret+'.invalid/path',kind:'file',contextRecovery:secret},secret,'stream-to-file',{reason:secret,errorCode:secret,responseType:secret,stage:secret,host:secret,cookie:secret,sourceMatches:2,firstAttempt:{errorCode:'HTTP_403',reason:secret,url:secret,httpStatus:403,firstAttempt:{reason:secret}}});
 assert.equal(report.includes(secret),false);assert.equal(report.includes('host'),false);const d=JSON.parse(report);assert.equal(d.firstAttempt.httpStatus,403);assert.equal(d.sourceMatches,2);assert.equal(d.errorCode,'UNKNOWN');
});
test('diagnostics identify the key-snapshot stage without revealing page URLs',()=>{
 const page='https://private.example/watch?token=secret';
 const report=JSON.parse(diagnostic({kind:'hls',url:'https://media.example/list.m3u8'},'SOURCE_CHANGED','hls-mp4-to-file',{stage:'key-snapshot',sourceCheck:'page-check',pageURL:page}));
 assert.equal(report.stage,'key-snapshot');assert.equal(report.sourceCheck,'page-check');
 assert.equal(JSON.stringify(report).includes('private.example'),false);assert.equal(JSON.stringify(report).includes('secret'),false);
});
test('same-document URL changes are allowed but committed reloads invalidate automatic source recovery',async()=>{
 const job={url,sourceTabId:1,sourcePageURL:'https://fixture.example.com/#one',sourcePageDocumentId:'original',sourceDocument:{tabId:1,frameId:0,documentId:'original'}};
 const api={tabs:{get:async()=>({url:'https://fixture.example.com/#two'})},scripting:{executeScript:async({target})=>[
  {frameId:0,documentId:'original',result:target.documentIds?{known:true,documentURL:'https://fixture.example.com/#two'}:null}
 ]}};
 assert.equal((await resolveSource(job,api)).ok,true,'same document ID survives a hash/history URL change');
 api.scripting.executeScript=async()=>[{frameId:0,documentId:'replacement',result:null}];
 assert.equal((await resolveSource(job,api)).code,'SOURCE_CHANGED','a real reload changes the browser document ID');
 api.tabs.get=async()=>({url:'https://fixture.example.com/#one',pendingUrl:'https://fixture.example.com/#two'});
 assert.equal((await resolveSource(job,api)).code,'SOURCE_CHANGED','do not inspect a provisional navigation');
});

import {fileName} from '../extension/media.mjs';
test('reserved filenames, long Korean/emoji and repeated extensions stay safe',()=>{for(const name of ['CON','NUL','COM1','LPT9'])assert.equal(fileName(name,url,'video/mp4'),'_'+name+'.mp4');assert.equal(fileName('영상.mp4.mp4',url,'video/mp4'),'영상.mp4');const name=fileName('한글😀'.repeat(100),url,'video/mp4');assert.ok(Array.from(name).length<=94);assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(name),false);});

import {parsePlaylist} from '../extension/hls-core.mjs';
test('HLS segment count ceiling and separate transfer cancellation remain bounded',async()=>{
 const list='#EXTM3U\n#EXT-X-TARGETDURATION:1\n'+Array.from({length:10001},(_,i)=>'#EXTINF:1,\n'+i+'.ts\n').join('')+'#EXT-X-ENDLIST';
 assert.throws(()=>parsePlaylist(list,url),{code:'HLS_SEGMENT_LIMIT'});
 const canceled=new AbortController(),a=sink(),b=sink();canceled.abort();
 const results=await Promise.allSettled([transferFile(url,{writable:a,signal:canceled.signal,fetchImpl:async()=>new Response('binary')}),transferFile(url,{writable:b,fetchImpl:async()=>new Response('binary')})]);
 assert.equal(results[0].status,'rejected');assert.equal(results[1].status,'fulfilled');assert.equal(a.closed,false);assert.equal(b.closed,true);
});
test('cancellation while disk write waits aborts that writer before commit',async()=>{
 const controller=new AbortController(),writable=sink();let resolveWrite,entered;
 const writing=new Promise(r=>entered=r);writable.write=()=>{entered();return new Promise(r=>resolveWrite=r);};writable.abort=async()=>{writable.aborted=true;resolveWrite?.();};
 const pending=transferFile(url,{writable,signal:controller.signal,fetchImpl:async()=>new Response(new Uint8Array(9000).fill(42))});await writing;controller.abort();await assert.rejects(pending,{name:'AbortError'});assert.equal(writable.closed,false);assert.equal(writable.aborted,true);
});
