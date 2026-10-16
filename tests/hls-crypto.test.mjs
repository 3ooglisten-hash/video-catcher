import test from 'node:test';
import assert from 'node:assert/strict';
import {createCipheriv} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {parsePlaylist,assemble} from '../extension/hls-core.mjs';
import {streamHls} from '../extension/hls-stream.mjs';
import {assembleHlsArchive} from '../extension/hls-archive.mjs';
import {createHlsFetch} from '../extension/hls-request.mjs';
import {diagnostic} from '../extension/download-utils.mjs';
const base='https://example.com/private/list.m3u8?token=secret';
const vod=body=>parsePlaylist('#EXTM3U\n'+body+'\n#EXT-X-ENDLIST',base);
const ts=Buffer.alloc(188*100,9);for(let i=0;i<ts.length;i+=188)ts[i]=71;
const key=Buffer.from('0123456789abcdef');
const encrypt=(bytes,k=key,seq=0n)=>{const iv=Buffer.from(seq.toString(16).padStart(32,'0'),'hex'),cipher=createCipheriv('aes-128-cbc',k,iv);return Buffer.concat([cipher.update(bytes),cipher.final()]);};
const entry=(url='s.ts')=>'#EXTINF:1,\n'+url;
const encrypted=()=>vod('#EXT-X-KEY:METHOD=AES-128,URI="k"\n'+entry());
function sink(){return {chunks:[],closed:false,aborted:false,async write(b){this.chunks.push(b.slice());},async close(){this.closed=true;},async abort(){this.aborted=true;this.chunks=[];}};}
const bytes=w=>Buffer.concat(w.chunks.map(Buffer.from));
const fixture=(cipher=encrypt(ts),k=key)=>async url=>new Response(url.endsWith('/k')?k:cipher);

test('AES-128 parsing: full 64-bit sequence, explicit IV, key rotation, METHOD=NONE and session keys',()=>{
 const p=vod('#EXT-X-MEDIA-SEQUENCE:9007199254740993\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n'+entry('a.ts')+'\n#EXT-X-DISCONTINUITY\n'+entry('b.ts')+'\n#EXT-X-KEY:METHOD=AES-128,URI="k",IV=0x123\n'+entry('c.ts')+'\n#EXT-X-KEY:METHOD=NONE\n'+entry('d.ts'));
 assert.equal(p.segments[0].encryption.iv,9007199254740993n.toString(16).padStart(32,'0'));assert.equal(p.segments[1].encryption.iv,9007199254740994n.toString(16).padStart(32,'0'));assert.equal(p.segments[2].encryption.iv,'00000000000000000000000000000123');assert.notEqual(p.segments[0].encryption.id,p.segments[2].encryption.id);assert.equal(p.segments[3].encryption,null);
 assert.equal(parsePlaylist('#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI="k"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nchild.m3u8',base).type,'master');
 for(const sequence of ['-1','18446744073709551616','1e2'])assert.throws(()=>vod('#EXT-X-MEDIA-SEQUENCE:'+sequence+'\n'+entry()),{code:'HLS_SEQUENCE_INVALID'});
 assert.throws(()=>vod('#EXT-X-MEDIA-SEQUENCE:18446744073709551615\n'+entry()+'\n'+entry()),{code:'HLS_SEQUENCE_INVALID'});
});
test('unsupported encryption, DRM, invalid key URI/IV and encrypted MAP without explicit IV stay distinct',()=>{
 for(const [tag,code,format] of [
  ['METHOD=SAMPLE-AES,URI="k"','HLS_ENCRYPTION_METHOD_UNSUPPORTED','identity'],
  ['METHOD=SAMPLE-AES,URI="skd://private",KEYFORMAT="com.apple.streamingkeydelivery"','HLS_DRM_UNSUPPORTED','fairplay'],
  ['METHOD=SAMPLE-AES,URI="https://secret",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"','HLS_DRM_UNSUPPORTED','widevine'],
  ['METHOD=AES-128,URI="k",KEYFORMAT="private-token"','HLS_ENCRYPTION_METHOD_UNSUPPORTED','other'],
  ['METHOD=AES-128,URI="data:secret"','HLS_KEY_INVALID','identity'],
  ['METHOD=AES-128,URI="k",IV=0xzz','HLS_IV_INVALID','identity']
 ])assert.throws(()=>vod('#EXT-X-KEY:'+tag+'\n'+entry()),e=>e.code===code&&e.keyFormat===format&&!e.message.includes('private-token'));
 assert.throws(()=>vod('#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXT-X-MAP:URI="init"\n'+entry('s.m4s')),{code:'HLS_IV_REQUIRED'});
});
test('native WebCrypto decrypts TS in direct and buffered modes with Node-encrypted reference bytes',async()=>{
 const p=encrypted(),w=sink();await streamHls(p,{writable:w,fetchImpl:fixture()});assert.deepEqual(bytes(w),ts);assert.equal(w.closed,true);
 assert.deepEqual(Buffer.from(await (await assemble(p,{fetchImpl:fixture()})).arrayBuffer()),ts);
 await assert.rejects(assemble(p,{fetchImpl:fixture(),maxBytes:ts.length-1}),{code:'HLS_SIZE_LIMIT'});
});
test('a pre-verified non-extractable player key decrypts only its matching KEY declaration without another key request',async()=>{
 const p=encrypted(),w=sink(),segment=p.segments[0],keyURL=segment.encryption.url,context={url:segment.url,sequence:segment.sequence,range:segment.range||null,iv:segment.encryption.iv};
 const staged=await crypto.subtle.importKey('raw',key,{name:'AES-CBC'},false,['decrypt']);let keyRequests=0,uses=0;
 const fetchImpl=async url=>{if(url===keyURL){keyRequests++;throw new Error('key endpoint must not be requested');}return new Response(encrypt(ts,key,BigInt(segment.sequence)));};
 fetchImpl.takePlayerKey=(url,keyId,actual)=>{assert.equal(url,keyURL);assert.equal(keyId,segment.encryption.id);assert.deepEqual(actual,context);uses++;return staged;};
 await streamHls(p,{writable:w,fetchImpl});assert.deepEqual(bytes(w),ts);assert.equal(w.closed,true);assert.equal(keyRequests,0);assert.equal(uses,1);
});
test('a verified key for a later segment decrypts earlier segments only in the same KEY declaration',async()=>{
 const source=vod('#EXT-X-KEY:METHOD=AES-128,URI="k"\n'+entry('a.ts')+'\n'+entry('b.ts')+'\n'+entry('c.ts'));
 const staged=await crypto.subtle.importKey('raw',key,{name:'AES-CBC'},false,['decrypt']);let requests=0,uses=0;
 const fetchImpl=async url=>{if(url.endsWith('/k')){requests++;throw new Error('verified key must not be requested');}const name=new URL(url).pathname.slice(1),segment=source.segments.find(s=>s.url===url),plain=ts,iv=BigInt(segment.sequence),cipher=createCipheriv('aes-128-cbc',key,Buffer.from(segment.encryption.iv,'hex'));return new Response(Buffer.concat([cipher.update(plain),cipher.final()]));};
 fetchImpl.takePlayerKey=(url,keyId,context)=>{assert.equal(url,source.segments[2].encryption.url);assert.equal(keyId,source.segments[2].encryption.id);assert.deepEqual(context,{url:source.segments[0].url,sequence:source.segments[0].sequence,range:null,iv:source.segments[0].encryption.iv});uses++;return staged;};
 const out=await assemble(source,{fetchImpl});assert.equal(uses,1);assert.equal(requests,0);assert.ok(out.size>0);
});
test('each KEY declaration can rotate at the same URI; implicit IV continues across discontinuities and clear segments',async()=>{
 const key2=Buffer.alloc(16,29),a=encrypt(ts,key,7n),b=encrypt(ts,key2,8n);
 const p=vod('#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n'+entry('a.ts')+'\n#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n'+entry('b.ts')+'\n#EXT-X-KEY:METHOD=NONE\n'+entry('c.ts'));
 let keys=0;const blob=await assembleHlsArchive(p,{fetchImpl:async url=>new Response(url.endsWith('/k')?(++keys===1?key:key2):url.endsWith('/a.ts')?a:url.endsWith('/b.ts')?b:ts)});assert.equal(keys,2);
 const result=spawnSync(process.env.PYTHON_EXECUTABLE||'python',['-c',"import sys,io,zipfile\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()));assert z.testzip() is None\np=z.read('playlist.m3u8');assert b'EXT-X-KEY' not in p and b'http' not in p and b'DISCONTINUITY' in p\nassert len(z.namelist())==5\nb=bytes(71 if i%188==0 else 9 for i in range(18800))\nassert all(z.read(n)==b for n in z.namelist() if n.endswith('.ts'))"],{input:Buffer.from(await blob.arrayBuffer())});assert.equal(result.status,0,result.stderr?.toString());
});
test('encrypted fMP4 initialization retains its declaration IV when segment key changes',async()=>{
 const init=Buffer.from([0,0,0,8,102,116,121,112]),part=Buffer.from([0,0,0,8,109,111,111,102]);
 const p=vod('#EXT-X-KEY:METHOD=AES-128,URI="k",IV=0x1\n#EXT-X-MAP:URI="i"\n#EXT-X-KEY:METHOD=AES-128,URI="k",IV=0x2\n'+entry('s.m4s'));
 const fetchImpl=async url=>new Response(url.endsWith('/k')?key:url.endsWith('/i')?encrypt(init,key,1n):encrypt(part,key,2n));
 const w=sink();await streamHls(p,{writable:w,fetchImpl});assert.deepEqual(bytes(w),Buffer.concat([init,part]));assert.deepEqual(Buffer.from(await (await assemble(p,{fetchImpl})).arrayBuffer()),Buffer.concat([init,part]));
});
test('403 does not silently switch to page credentials; an explicit page-mode attempt can read binary keys',async()=>{
 const special=Buffer.from('<html>1234567890');assert.equal(special.length,16);let direct=0,page=0;
 const blocked=createHlsFetch({directFetch:async()=>{direct++;return new Response('denied',{status:403});},pageFetch:async()=>{page++;return new Response(special);},allowedOrigins:()=>[new URL(base).origin]});
 const failed=sink();await assert.rejects(streamHls(encrypted(),{writable:failed,fetchImpl:blocked}),{code:'HTTP_403',stage:'segment-fetch'});
 assert.equal(direct,1);assert.equal(page,0);assert.equal(failed.closed,false);assert.equal(failed.aborted,true);
 let pageOptions,extensionCalls=0;
 const explicit=createHlsFetch({getMode:()=> 'original-page',directFetch:async()=>{extensionCalls++;return new Response('wrong');},
   pageFetch:async(url,options)=>{page++;pageOptions=options;return new Response(url.endsWith('/k')?special:encrypt(ts,special));},allowedOrigins:()=>[new URL(base).origin]});
 const w=sink();await streamHls(encrypted(),{writable:w,fetchImpl:explicit});assert.deepEqual(bytes(w),ts);
 assert.equal(extensionCalls,0);assert.ok(page>=2);assert.equal(pageOptions.credentials,'same-origin');
});
test('wrong key length, padding, plaintext format, and HTTP denial never close or retain partial output',async()=>{
 for(const [fetchImpl,code,stage,httpStatus] of [
  [fixture(encrypt(ts),key.subarray(0,15)),'HLS_KEY_SIZE','key-fetch',undefined],
  [fixture(encrypt(ts),Buffer.alloc(16,13)),'HLS_DECRYPT_FAILED','segment-decrypt',200],
  [fixture(encrypt(Buffer.from('not a media file'))),'HLS_TS_FORMAT','segment-fetch',200],
  [async url=>url.endsWith('/k')?new Response('denied',{status:403}):new Response(encrypt(ts)),'HTTP_403','key-fetch',403],
  [fixture(encrypt(ts).subarray(0,-1)),'HLS_CIPHERTEXT_INVALID','segment-fetch',200]
 ]){const w=sink();await assert.rejects(streamHls(encrypted(),{writable:w,fetchImpl}),e=>e.code===code&&e.stage===stage&&(httpStatus===undefined||e.httpStatus===httpStatus));assert.equal(w.closed,false);assert.equal(w.aborted,true);assert.equal(w.chunks.length,0);}
});
test('encrypted segment memory bound, short response and cancellation preserve transaction semantics',async()=>{
 let canceled=false;const tooLarge=()=>new Response(new ReadableStream({cancel(){canceled=true;}}),{headers:{'content-length':String(64*1024*1024+16)}});
 const w=sink();await assert.rejects(streamHls(encrypted(),{writable:w,fetchImpl:tooLarge}),{code:'HLS_ENCRYPTED_SEGMENT_SIZE_LIMIT'});assert.equal(canceled,true);assert.equal(w.closed,false);
 await assert.rejects(streamHls(encrypted(),{writable:sink(),fetchImpl:async()=>new Response(encrypt(ts),{headers:{'content-length':String(encrypt(ts).length+16)}})}),{code:'HLS_SIZE_MISMATCH'});
 const control=new AbortController(),c=sink();c.write=async function(b){this.chunks.push(b);control.abort();};await assert.rejects(streamHls(encrypted(),{writable:c,signal:control.signal,fetchImpl:fixture()}),{code:'CANCELED'});assert.equal(c.closed,false);assert.equal(c.aborted,true);
});
test('encryption diagnostics allow only fixed method/format vocabulary and omit keys, IVs and addresses',()=>{
 globalThis.chrome={runtime:{getManifest:()=>({version:'1.12.0'})}};
 const report=diagnostic({kind:'hls'},'HLS_DRM_UNSUPPORTED','hls-stream-to-file',{encryptionMethod:'SAMPLE-AES',keyFormat:'fairplay',stage:'key-fetch',key:'secret',iv:'secret',url:base});
 assert.equal(JSON.parse(report).keyFormat,'fairplay');assert.ok(!/secret|example.com|private/.test(report));
 const other=JSON.parse(diagnostic({kind:'hls'},'HLS_KEY_SIZE','hls-buffer',{encryptionMethod:'private',keyFormat:base}));assert.equal(other.encryptionMethod,undefined);assert.equal(other.keyFormat,undefined);
});
test('encrypted byte ranges use the full requested ciphertext and correct sequence IV',async()=>{
 const a=encrypt(ts,key,21n),b=encrypt(ts,key,22n),body=Buffer.concat([a,b]),ranges=[];
 const p=vod('#EXT-X-MEDIA-SEQUENCE:21\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXT-X-BYTERANGE:'+a.length+'@0\n'+entry('all.ts')+'\n#EXT-X-BYTERANGE:'+b.length+'\n'+entry('all.ts'));
 const fetchImpl=async(url,options)=>{if(url.endsWith('/k'))return new Response(key);const range=options.headers.Range;ranges.push(range);const [,start,end]=/bytes=(\d+)-(\d+)/.exec(range);return new Response(body.subarray(+start,+end+1),{status:206,headers:{'content-range':`bytes ${start}-${end}/${body.length}`}});};
 const w=sink();await streamHls(p,{writable:w,fetchImpl});assert.deepEqual(bytes(w),Buffer.concat([ts,ts]));assert.deepEqual(ranges,[`bytes=0-${a.length-1}`,`bytes=${a.length}-${body.length-1}`]);
});
test('a later rotated key failure aborts bytes already written by earlier segments',async()=>{
 const p=vod('#EXT-X-KEY:METHOD=AES-128,URI="k"\n'+entry('a.ts')+'\n#EXT-X-KEY:METHOD=AES-128,URI="missing"\n'+entry('b.ts'));
 const w=sink();let written=0;w.write=async function(b){written+=b.length;this.chunks.push(b.slice());};
 const fetchImpl=async url=>url.endsWith('/missing')?new Response('denied',{status:403}):new Response(url.endsWith('/k')?key:encrypt(ts,key,url.endsWith('/b.ts')?1n:0n));
 await assert.rejects(streamHls(p,{writable:w,fetchImpl}),e=>e.code==='HTTP_403'&&e.stage==='key-fetch'&&e.httpStatus===403&&e.segmentIndex===2);assert.equal(written,ts.length);assert.equal(w.closed,false);assert.equal(w.aborted,true);assert.equal(w.chunks.length,0);
});
