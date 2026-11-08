import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {createCipheriv} from 'node:crypto';
import {checkedKeyResponse} from '../extension/hls-key-response.mjs';
import {inspectPlayerKey,readPlayerKeyForJob,checkedKeyContext} from '../extension/player-key.mjs';
import {createHlsFetch} from '../extension/hls-request.mjs';
import {createPlayerKeyRequest,failedSegmentKeyContext} from '../extension/player-key-request.mjs';
import {diagnostic} from '../extension/download-utils.mjs';
const root='https://example.com/current.m3u8?private=1',url='https://example.com/current.key?private=2';
const envelope={bytecode_cipher:'test-only',bytecode_nonce:'test-only',session_seed:'test-only',encrypted_key:'test-only',key_length:16,version:5};
const envelopeResponse=()=>new Response(JSON.stringify(envelope),{headers:{'content-type':'application/json'}});
function environment(extra=''){
 const context=vm.createContext({URL});vm.runInContext(`
 const root=${JSON.stringify(root)},keyURL=${JSON.stringify(url)};
 globalThis.location={href:'https://example.com/player'};
 globalThis.video={readyState:4,mediaKeys:null};
 globalThis.data={method:'AES-128',keyFormat:'identity',uri:keyURL,key:Uint8Array.from({length:16},(_,i)=>i+1)};
 globalThis.hls={_media:video,url:root,config:{emeEnabled:false},streamController:{keyLoader:{keyUriToKeyInfo:{[keyURL]:{decryptdata:data,mediaKeySessionContext:null}}}}};
 video._l5={hls};
 globalThis.document={querySelectorAll:s=>s==='video'?[video]:[]};
 globalThis.inspect=${inspectPlayerKey.toString()};${extra}`,context);
 return context;
}
const run=context=>JSON.parse(JSON.stringify(vm.runInContext('inspect(root,keyURL)',context)));
test('bounded key response distinguishes binary, wrapped keys, JSON errors, HTML and oversized bodies',async()=>{
 for(const body of [new Uint8Array(16),new TextEncoder().encode('<html>1234567890'),new TextEncoder().encode('{"test":1234567}')]){assert.equal(body.length,16);const out=await checkedKeyResponse(new Response(body));assert.deepEqual(new Uint8Array(await out.arrayBuffer()),body);}
 await assert.rejects(checkedKeyResponse(envelopeResponse()),e=>e.code==='HLS_KEY_ENVELOPE'&&e.keyResponseFormat==='encrypted-envelope'&&e.bodyKind==='json'&&!e.message.includes('test-only'));
 await assert.rejects(checkedKeyResponse(new Response('{"error":"not permitted"}')),{code:'HLS_KEY_JSON_RESPONSE'});
 await assert.rejects(checkedKeyResponse(new Response('<html>not permitted</html>')),{code:'HLS_KEY_HTML_RESPONSE'});
 let canceled=false;const response=new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array(8193));},cancel(){canceled=true;}}));await assert.rejects(checkedKeyResponse(response),{code:'HLS_KEY_RESPONSE_SIZE_LIMIT'});assert.equal(canceled,true);
 await assert.rejects(checkedKeyResponse(new Response(new Uint8Array(15),{headers:{'content-length':'16'}})),{code:'HLS_SIZE_MISMATCH'});
});

test('failed segment key recheck targets only its exact playlist key context',()=>{
 const playlist={segments:[
  {url:'https://example.com/s1.ts',sequence:'700',range:null,encryption:{url:'https://example.com/k1',iv:'000000000000000000000000000002bc',id:1}},
  {url:'https://example.com/s2.ts',sequence:'701',range:{start:10,end:29},encryption:{url:'https://example.com/k2',iv:'000000000000000000000000000002bd',id:2}}
 ]};
 assert.deepEqual(failedSegmentKeyContext(playlist,2),{keyURL:'https://example.com/k2',keyId:2,keyContext:{url:'https://example.com/s2.ts',sequence:'701',range:{start:10,end:29},iv:'000000000000000000000000000002bd'}});
 assert.equal(failedSegmentKeyContext(playlist,0),null);
 assert.equal(failedSegmentKeyContext(playlist,3),null);
 assert.equal(failedSegmentKeyContext({...playlist,init:{encryption:{url:'https://example.com/init.key'}}},1),null);
});
test('verified cache recheck stages a non-extractable key for one matching HLS KEY declaration',async()=>{
 const prior=globalThis.chrome,bytes=Uint8Array.from({length:16},(_,i)=>i+1),context={url:'https://example.com/segment-5.ts',sequence:'5',iv:'00'.repeat(16),range:null};
 globalThis.chrome={runtime:{sendMessage:async()=>{throw new Error('staged key use must not send a message');}}};
 const read=createPlayerKeyRequest('bound-job',{stagedKeyTtlMs:1000});
 try{
  assert.equal(await read.stageVerifiedKey(url,4,context,bytes),true);bytes.fill(0);
  assert.equal(read.takeStagedCryptoKey(url,5),null);
  const staged=read.takeStagedCryptoKey(url,4);assert.equal(staged.type,'secret');assert.equal(staged.extractable,false);assert.equal(staged.algorithm.name,'AES-CBC');assert.deepEqual(staged.usages,['decrypt']);
  const cipher=createCipheriv('aes-128-cbc',Buffer.from(Array.from({length:16},(_,i)=>i+1)),Buffer.alloc(16));const ciphertext=Buffer.concat([cipher.update(Buffer.from('verified cache key')),cipher.final()]);
  const plaintext=await crypto.subtle.decrypt({name:'AES-CBC',iv:new Uint8Array(16)},staged,ciphertext);
  assert.equal(Buffer.from(plaintext).toString(),'verified cache key');assert.equal(read.takeStagedCryptoKey(url,4),null);
  assert.equal(await read.stageVerifiedKey('http://example.com/key',4,context,new Uint8Array(16)),false);
  assert.equal(await read.stageVerifiedKey(url,4,{...context,url:'http://example.com/segment.ts'},new Uint8Array(16).fill(8)),true);
 }finally{read.clearStagedKey();globalThis.chrome=prior;}
});
test('staged player key expires and can be explicitly cleared',async()=>{
 const read=createPlayerKeyRequest('bound-job',{stagedKeyTtlMs:15}),context={url:'https://example.com/segment.ts',sequence:'9',iv:'00'.repeat(16),range:null};
 try{
  assert.equal(await read.stageVerifiedKey(url,1,context,new Uint8Array(16).fill(4)),true);
  await new Promise(resolve=>setTimeout(resolve,30));assert.equal(read.takeStagedCryptoKey(url,1),null);
  assert.equal(await read.stageVerifiedKey(url,1,context,new Uint8Array(16).fill(4)),true);read.clearStagedKey();assert.equal(read.takeStagedCryptoKey(url,1),null);
 }finally{read.clearStagedKey();}
});
test('HLS request transport exposes only the staged key handoff and emits fixed diagnostics',async()=>{
 const context={url:'https://example.com/segment.ts',sequence:'9',iv:'00'.repeat(16),range:null},reader=createPlayerKeyRequest('bound-job'),events=[];
 try{
  assert.equal(await reader.stageVerifiedKey(url,9,context,new Uint8Array(16).fill(7)),true);
  const fetchImpl=createHlsFetch({playerKey:reader,onKeyRecovery:value=>events.push(value)}),key=fetchImpl.takePlayerKey(url,9,context);
  assert.equal(key.type,'secret');assert.equal(fetchImpl.takePlayerKey(url,9,context),null);
  assert.deepEqual(events,[{keyResponseFormat:'encrypted-envelope',keyRecovery:'success',keySource:'player-cache'}]);
 }finally{reader.clearStagedKey();}
});
test('serialized reader uses only the matching active Hls instance and leaves its cached bytes intact',()=>{
 const c=environment();assert.deepEqual(run(c),{ok:true,bytes:Array.from({length:16},(_,i)=>i+1),keyCheck:'ready',keyMatch:'exact-uri'});assert.equal(vm.runInContext('data.key[0]',c),1);
 for(const [change,code] of [["hls.url='https://example.com/other'",'HLS_PLAYER_NOT_MATCHED'],['hls._media={}', 'HLS_PLAYER_NOT_MATCHED'],['video.readyState=1','HLS_PLAYER_KEY_NOT_READY'],["data.uri='https://example.com/other.key'",'HLS_PLAYER_KEY_NOT_READY'],['data.key=new Uint8Array(15)','HLS_PLAYER_KEY_NOT_READY'],['delete data.key','HLS_PLAYER_KEY_NOT_READY']])assert.equal(run(environment(change)).code,code);
});
test('a same-document route change does not block a still-matching cached player key',()=>{
 const c=environment("location.href='https://example.com/watch/next-route'");
 assert.deepEqual(run(c),{ok:true,bytes:Array.from({length:16},(_,i)=>i+1),keyCheck:'ready',keyMatch:'exact-uri'});
});
test('reads only a cached AES key attached to the exact selected fragment when the URI index has rotated',()=>{
 const segment='https://example.com/segment-5.ts',keyContext={url:segment,sequence:'5',iv:'00'.repeat(16),range:null};
 const c=environment(`
  const fragment={sn:5,_url:${JSON.stringify(segment)},_decryptdata:{method:'AES-128',keyFormat:'identity',uri:keyURL,iv:new Uint8Array(16),key:Uint8Array.from({length:16},(_,i)=>i+9)}};
  hls.streamController.keyLoader.keyUriToKeyInfo={};
  hls.levelController={_levels:[{details:{url:root,fragments:[fragment]}}]};
 `);
 const result=JSON.parse(JSON.stringify(vm.runInContext(`inspect(root,keyURL,${JSON.stringify(keyContext)})`,c)));
 assert.deepEqual(result,{ok:true,bytes:Array.from({length:16},(_,i)=>i+9),keyCheck:'ready',keyMatch:'segment-bound'});
 const wrong=environment(`
  const fragment={sn:5,_url:${JSON.stringify(segment)},_decryptdata:{method:'AES-128',keyFormat:'identity',uri:keyURL,iv:Uint8Array.from({length:16},(_,i)=>i===15?1:0),key:Uint8Array.from({length:16},(_,i)=>i+9)}};
  hls.streamController.keyLoader.keyUriToKeyInfo={};
  hls.levelController={_levels:[{details:{url:root,fragments:[fragment]}}]};
 `);
 const rejected=JSON.parse(JSON.stringify(vm.runInContext(`inspect(root,keyURL,${JSON.stringify(keyContext)})`,wrong)));
 assert.equal(rejected.ok,false);assert.equal(rejected.keyMatch,'none');
 const drm=environment(`
  const fragment={sn:5,_url:${JSON.stringify(segment)},_decryptdata:{method:'AES-128',keyFormat:'identity',uri:keyURL,iv:new Uint8Array(16),key:Uint8Array.from({length:16},(_,i)=>i+9)}};
  hls.streamController.keyLoader.keyUriToKeyInfo={[keyURL]:{decryptdata:fragment._decryptdata,mediaKeySessionContext:{}}};
  hls.levelController={_levels:[{details:{url:root,fragments:[fragment]}}]};
 `);
 const protectedResult=JSON.parse(JSON.stringify(vm.runInContext(`inspect(root,keyURL,${JSON.stringify(keyContext)})`,drm)));
 assert.equal(protectedResult.code,'HLS_DRM_UNSUPPORTED');
});
test('reader refuses EME, non-identity/sample encryption and conflicting keys without invoking page accessors',()=>{
 for(const change of ['video.mediaKeys={}','hls.config.emeEnabled=true','hls.streamController.keyLoader.keyUriToKeyInfo[keyURL].mediaKeySessionContext={}',"data.method='SAMPLE-AES'","data.keyFormat='com.apple.streamingkeydelivery'"])assert.equal(run(environment(change)).code,'HLS_DRM_UNSUPPORTED');
 const c=environment("globalThis.calls=0;Object.defineProperty(video,'_l5',{get(){calls++;throw Error('must not call');}});delete globalThis.hls;");assert.equal(run(c).code,'HLS_PLAYER_NOT_MATCHED');assert.equal(vm.runInContext('calls',c),0);
 const conflict=environment("globalThis.hlsPlayer={...hls,streamController:{keyLoader:{keyUriToKeyInfo:{[keyURL]:{decryptdata:{...data,key:new Uint8Array(16)},mediaKeySessionContext:null}}}}};");assert.equal(run(conflict).code,'HLS_PLAYER_KEY_AMBIGUOUS');
});
test('wrapped-key recovery returns only 16 bytes without switching segment transport or calling page fetch',async()=>{
 let pageCalls=0,keyCalls=0;const recovery=[],key=Uint8Array.from({length:16},(_,i)=>i+1);
 const fetchImpl=createHlsFetch({directFetch:async()=>envelopeResponse(),pageFetch:async()=>{pageCalls++;throw Error('must not retry');},playerKey:async(u)=>{assert.equal(u,url);keyCalls++;return key.slice();},onKeyRecovery:value=>recovery.push(value)});
 const response=await fetchImpl(url,{mediaStage:'key-fetch'});assert.deepEqual(new Uint8Array(await response.arrayBuffer()),key);assert.equal(pageCalls,0);assert.equal(keyCalls,1);assert.equal(recovery.at(-1).keySource,'player-cache');assert.ok(!JSON.stringify(recovery).includes('private'));
});
test('missing player key and JSON errors do not launch an unapproved page retry',async()=>{
 let pageCalls=0;
 const wrapped=createHlsFetch({directFetch:async()=>envelopeResponse(),pageFetch:async()=>{pageCalls++;},playerKey:async()=>{throw Object.assign(new Error('safe'),{code:'HLS_PLAYER_KEY_NOT_READY',safeMessage:'safe'});}});
 await assert.rejects(wrapped(url,{mediaStage:'key-fetch'}),{code:'HLS_PLAYER_KEY_NOT_READY',stage:'key-fetch'});assert.equal(pageCalls,0);
 const json=createHlsFetch({directFetch:async()=>new Response('{"error":"denied"}'),pageFetch:async()=>{pageCalls++;throw Object.assign(new Error('safe'),{code:'PAGE_FETCH_FAILED'});}});
 await assert.rejects(json(url,{mediaStage:'key-fetch'}),e=>e.code==='HLS_KEY_JSON_RESPONSE'&&e.httpStatus===200&&e.bodyKind==='json');assert.equal(pageCalls,0);
});
test('key-cache recovery polls only the bound memory reader and succeeds when the selected segment key appears',async()=>{
 const prior=globalThis.chrome,control=new AbortController(),messages=[],waitStates=[];let reads=0;
 const keyContext={url:'https://example.com/segment-5.ts',sequence:'5',iv:'00'.repeat(16),range:null};
 globalThis.chrome={runtime:{sendMessage:async message=>{
  messages.push(message);assert.equal(message.jobId,'bound-job');assert.equal(message.url,url);assert.deepEqual(message.keyContext,keyContext);
  reads++;
   if(reads===1)return {ok:false,code:'HLS_PLAYER_KEY_NOT_READY',sourceDiagnostics:{playerKeyCheck:'key-not-cached',sourcePlayingCount:1}};
   if(reads===2)return {ok:false,code:'HLS_PLAYER_KEY_NOT_READY',sourceDiagnostics:{playerKeyCheck:'segment-mismatch',sourcePlayingCount:1}};
  return {ok:true,bytes:Array(16).fill(7),sourceDiagnostics:{playerKeyCheck:'ready',playerKeyMatch:'segment-bound',sourcePlayingCount:1}};
 }}};
 try{
  const read=createPlayerKeyRequest('bound-job',{cacheWaitMs:1000,pollIntervalMs:100,onWait:value=>waitStates.push(value.state)});
  const result=await read(url,{signal:control.signal,keyContext});
  assert.deepEqual(Array.from(result),Array(16).fill(7));assert.equal(result.keySource,'player-cache');assert.equal(reads,3);
  assert.deepEqual(waitStates,['waiting','ready']);assert.ok(messages.every(message=>message.type==='READ_PLAYER_KEY'));
  assert.equal(new Set(messages.map(message=>message.requestId)).size,3);
 }finally{globalThis.chrome=prior;}
});
test('cache polling stops at its deadline; segment mismatch may resolve but DRM never waits',async t=>{
 const prior=globalThis.chrome,waitStates=[];let reads=0;
 globalThis.chrome={runtime:{sendMessage:async()=>{reads++;return {ok:false,code:'HLS_PLAYER_KEY_NOT_READY',sourceDiagnostics:{playerKeyCheck:'key-not-cached',sourcePlayingCount:0}};}}};
 try{
  // Drive the deadline explicitly; a busy CI runner may otherwise oversleep
  // the entire 320 ms budget before the second poll.
  let clockMs=0;
  const clock=t.mock.method(globalThis.performance,'now',()=>clockMs);
  t.mock.timers.enable({apis:['setTimeout']});
  const read=createPlayerKeyRequest('bound-job',{cacheWaitMs:320,pollIntervalMs:100,onWait:value=>waitStates.push(value.state)});
  const rejected=assert.rejects(read(url),error=>error.code==='HLS_PLAYER_KEY_NOT_READY'&&/최대 1초 동안 확인하지 못했습니다/.test(error.safeMessage));
  await new Promise(resolve=>setImmediate(resolve));
  for(const delta of [100,100,100,20]){
   clockMs+=delta;t.mock.timers.tick(delta);
   await new Promise(resolve=>setImmediate(resolve));
  }
  await rejected;
  assert.equal(reads,4);assert.deepEqual(waitStates,['waiting','timed-out']);
  t.mock.timers.reset();clock.mock.restore();
   reads=0;waitStates.length=0;
   globalThis.chrome.runtime.sendMessage=async()=>{reads++;if(reads===1)return {ok:false,code:'HLS_PLAYER_KEY_NOT_READY',sourceDiagnostics:{playerKeyCheck:'segment-mismatch',sourcePlayingCount:1}};return {ok:true,bytes:Array(16).fill(9),sourceDiagnostics:{playerKeyCheck:'ready',sourcePlayingCount:1}};};
   const recovered=await createPlayerKeyRequest('bound-job',{cacheWaitMs:1000,pollIntervalMs:100,onWait:value=>waitStates.push(value.state)})(url);
   assert.deepEqual(Array.from(recovered),Array(16).fill(9));assert.equal(reads,2);assert.deepEqual(waitStates,['waiting','ready']);
   reads=0;waitStates.length=0;
   globalThis.chrome.runtime.sendMessage=async()=>{reads++;return {ok:false,code:'HLS_DRM_UNSUPPORTED',sourceDiagnostics:{playerKeyCheck:'segment-mismatch',sourcePlayingCount:1}};};
   await assert.rejects(createPlayerKeyRequest('bound-job',{cacheWaitMs:1000,onWait:value=>waitStates.push(value.state)})(url),{code:'HLS_DRM_UNSUPPORTED'});
   assert.equal(reads,1);assert.deepEqual(waitStates,[]);
 }finally{globalThis.chrome=prior;}
});
test('cancel during cache polling prevents another inspection',async()=>{
 const prior=globalThis.chrome,control=new AbortController();let reads=0;let waiting;
 const atWait=new Promise(resolve=>{waiting=resolve;});
 globalThis.chrome={runtime:{sendMessage:async message=>{
  if(message.type==='CANCEL_PLAYER_KEY')return {ok:true};
  reads++;return {ok:false,code:'HLS_PLAYER_KEY_NOT_READY',sourceDiagnostics:{playerKeyCheck:'key-not-cached',sourcePlayingCount:1}};
 }}};
 try{
  const read=createPlayerKeyRequest('bound-job',{cacheWaitMs:1000,pollIntervalMs:100,onWait:value=>{if(value.state==='waiting')waiting();}})(url,{signal:control.signal});
  await atWait;control.abort();await assert.rejects(read,{name:'AbortError'});await new Promise(resolve=>setTimeout(resolve,120));assert.equal(reads,1);
 }finally{globalThis.chrome=prior;}
});
test('key recovery is canceled before returning bytes and late bridge results are erased',async()=>{
 const prior=globalThis.chrome,control=new AbortController();let finish;const raw=Array(16).fill(5);
 globalThis.chrome={runtime:{sendMessage:message=>message.type==='READ_PLAYER_KEY'?new Promise(r=>finish=r):Promise.resolve({ok:true})}};
 try{const read=createPlayerKeyRequest('id')(url,{signal:control.signal});control.abort();await assert.rejects(read,{name:'AbortError'});finish({ok:true,bytes:raw});await new Promise(r=>setTimeout(r,0));assert.deepEqual(raw,Array(16).fill(0));}finally{globalThis.chrome=prior;}
});
test('source binding rejects replacement documents before returning cached keys',async()=>{
 const job={url:root,sourceTabId:10,sourcePageURL:'https://example.com/watch',sourcePageDocumentId:'top',sourceDocument:{tabId:10,frameId:7,documentId:'frame',documentURL:'https://example.com/player'}};
 for(const replace of [false,true]){
  const api={tabs:{get:async()=>({url:job.sourcePageURL})},scripting:{executeScript:async options=>{
   if(options.target.frameIds)return [{frameId:0,documentId:'top',result:job.sourcePageURL}];
   if(options.world==='MAIN')return [{frameId:7,documentId:'frame',result:{ok:true,bytes:Array(16).fill(1)}}];
   if(options.args)return [{frameId:7,documentId:'frame',result:{known:true,documentURL:job.sourceDocument.documentURL}}];
   return [{frameId:7,documentId:replace?'new-frame':'frame',result:job.sourceDocument.documentURL}];
  }}};
  const result=await readPlayerKeyForJob(job,url,api);assert.equal(result.ok,!replace);if(replace)assert.equal(result.code,'SOURCE_CHANGED');
 }
});
test('new diagnostic enums never copy response values, keys, URLs or custom strings',()=>{
 const prior=globalThis.chrome;globalThis.chrome={runtime:{getManifest:()=>({version:'1.13.0'})}};
 try{const value=JSON.parse(diagnostic({kind:'hls'},'HLS_PLAYER_KEY_NOT_READY','hls-archive-to-file',{keySource:'player-cache',keyRecovery:'failed',playerKeyWait:'timed-out',keyResponseFormat:'encrypted-envelope',fallbackErrorCode:'PAGE_FETCH_FAILED',bytes:Array(16).fill(5),keyURL:url,body:envelope}));assert.equal(value.keySource,'player-cache');assert.equal(value.keyRecovery,'failed');assert.equal(value.playerKeyWait,'timed-out');assert.equal(value.fallbackErrorCode,'PAGE_FETCH_FAILED');assert.ok(!JSON.stringify(value).includes('test-only'));assert.equal(value.bytes,undefined);assert.equal(value.keyURL,undefined);}finally{globalThis.chrome=prior;}
});
