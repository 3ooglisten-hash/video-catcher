import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createCipheriv} from 'node:crypto';
import {parsePlaylist} from '../extension/hls-core.mjs';
import {hlsError} from '../extension/hls-errors.mjs';
import {assembleHlsMp4,streamHlsMp4,MAX_MP4_SEGMENT_BYTES} from '../extension/hls-mp4.mjs';
import {Input,BufferSource,MP4,EncodedPacketSink} from '../extension/vendor/mediabunny-1.61.5.mjs';
const root=new URL('./fixtures/mp4/',import.meta.url),base='https://fixture.invalid/list.m3u8?token=PRIVATE';
for(const name of ['VideoEncoder','AudioEncoder','VideoDecoder','AudioDecoder'])globalThis[name]=class {constructor(){throw Error(name+' must never run');}static isConfigSupported(){throw Error(name+' must never run');}};
async function fixture(kind='ts'){
 const folder=new URL(kind+'/',root),text=await fs.readFile(new URL('list.m3u8',folder),'utf8');
 const playlist=parsePlaylist(text,base),requests=[];
 return {text,playlist,requests,fetchImpl:async u=>{const name=new URL(u).pathname.slice(1);requests.push(name);return new Response(await fs.readFile(new URL(name,folder)),{headers:{'content-type':'application/octet-stream'}});}};
}
function sink(){return {writes:[],closed:false,aborted:false,async write(chunk){this.writes.push({...chunk,data:chunk.data.slice()});},async close(){this.closed=true;},async abort(){this.aborted=true;this.writes=[];}};}
async function describe(blob){
 const input=new Input({source:new BufferSource(await blob.arrayBuffer()),formats:[MP4]});
 try{
  const tracks=await input.getTracks(),counts=[];
  for(const track of tracks){let n=0;for await(const packet of new EncodedPacketSink(track).packets()){assert.ok(packet.data.length);n++;}counts.push({type:track.type,codec:await track.getCodec(),n});}
  return {tracks:counts,duration:await input.computeDuration()};
 }finally{input.dispose();}
}
for(const kind of ['ts','fmp4','bframes','hevc','silent','ts-reset','fmp4-reset'])test(kind+' produces one MP4 preserving all video packets without any codec API',async()=>{
 const f=await fixture(kind),progress=[],info=[];
 const blob=await assembleHlsMp4(f.playlist,{fetchImpl:f.fetchImpl,onProgress:p=>progress.push(p),onTracks:t=>info.push(t)});
 assert.equal(blob.type,'video/mp4');
 const result=await describe(blob),expected=kind.endsWith('reset')?300:150;
 assert.equal(result.tracks.find(t=>t.type==='video').n,expected);
 assert.equal(result.tracks.length,kind==='silent'?1:2);
 if(kind!=='silent')assert.equal(result.tracks.find(t=>t.type==='audio').n,kind.endsWith('reset')?566:283);
 assert.ok(Math.abs(result.duration-expected/25)<.15,result.duration);
 assert.equal(progress.at(-1).phase,'commit');assert.equal(progress.at(-1).completed,f.playlist.segments.length);
 assert.equal(info[0].audioTracks,kind==='silent'?0:1);
 assert.ok(!Buffer.from(await blob.arrayBuffer()).includes(Buffer.from('PRIVATE')));
});
test('AES key rotation uses existing decryptor and copies all plaintext media packets',async()=>{
 const f=await fixture(),keys=[Buffer.alloc(16,1),Buffer.alloc(16,2)],keyCalls=[];
 const parts=f.playlist.segments;const lines=['#EXTM3U','#EXT-X-TARGETDURATION:2','#EXT-X-DISCONTINUITY'];
 for(let i=0;i<parts.length;i++){if(i<2)lines.push(`#EXT-X-KEY:METHOD=AES-128,URI="key${i}"`);lines.push('#EXTINF:2,',`s${i}.ts`);}lines.push('#EXT-X-ENDLIST');
 const playlist=parsePlaylist(lines.join('\n'),base);
 const fetchImpl=async u=>{
  const path=new URL(u).pathname.slice(1);if(path.startsWith('key')){keyCalls.push(path);return new Response(keys[Number(path.slice(3))].slice());}
  const i=Number(path.match(/\d+/)[0]),iv=Buffer.alloc(16);iv.writeUInt32BE(i,12);
  const plain=Buffer.from(await (await f.fetchImpl(parts[i].url)).arrayBuffer()),cipher=createCipheriv('aes-128-cbc',keys[Math.min(i,1)],iv);
  return new Response(Buffer.concat([cipher.update(plain),cipher.final()]));
 };
 const blob=await assembleHlsMp4(playlist,{fetchImpl});assert.equal((await describe(blob)).tracks[0].n,150);assert.deepEqual(keyCalls,['key0','key1']);
});
test('streamed MP4 restart reuses prior declaration keys and a staged key for the failed declaration',async()=>{
 const f=await fixture(),basePlaylist=f.text.split(/\r?\n/).filter(Boolean),playlistText=[
  ...basePlaylist.slice(0,5),
  '#EXT-X-KEY:METHOD=AES-128,URI="key"',
  '#EXTINF:2.000000,','part-000.ts','#EXT-X-KEY:METHOD=AES-128,URI="key"',
  '#EXTINF:2.000000,','part-001.ts','#EXTINF:2.000000,','part-002.ts','#EXT-X-ENDLIST'
 ].join('\n');
 const playlist=parsePlaylist(playlistText,base),failedSegment=playlist.segments[1],key1=Buffer.from('verified-cache-1'),key2=Buffer.from('verified-cache-2'),encrypted=new Map(),keyCache=new Map();
 for(const item of playlist.segments){const itemKey=item.encryption.id===1?key1:key2,cipher=createCipheriv('aes-128-cbc',itemKey,Buffer.from(item.encryption.iv,'hex'));encrypted.set(item.url,Buffer.concat([cipher.update(await fs.readFile(new URL(new URL(item.url).pathname.slice(1),new URL('ts/',root)))),cipher.final()]));}
 let initialKeyRequests=0;
 const firstFetch=async url=>{if(url.endsWith('/key')){initialKeyRequests++;if(initialKeyRequests===1)return new Response(key1);throw hlsError('HLS_PLAYER_KEY_NOT_READY','synthetic cache miss',{stage:'key-fetch'});}if(encrypted.has(url))return new Response(encrypted.get(url));return f.fetchImpl(url);};
 const failedWriter=sink();await assert.rejects(streamHlsMp4(playlist,{writable:failedWriter,fetchImpl:firstFetch,keyCache}),e=>e.code==='HLS_PLAYER_KEY_NOT_READY'&&e.segmentIndex===2);assert.equal(failedWriter.aborted,true);assert.equal(initialKeyRequests,2);
 const staged=await crypto.subtle.importKey('raw',key2,{name:'AES-CBC'},false,['decrypt']);let retryKeyRequests=0,uses=0;
 const retryFetch=async url=>{if(url.endsWith('/key')){retryKeyRequests++;throw new Error('retry must reuse in-memory keys');}if(encrypted.has(url))return new Response(encrypted.get(url));return f.fetchImpl(url);};
 retryFetch.takePlayerKey=(url,keyId,context)=>{assert.equal(url,failedSegment.encryption.url);assert.equal(keyId,failedSegment.encryption.id);assert.deepEqual(context,{url:failedSegment.url,sequence:failedSegment.sequence,range:null,iv:failedSegment.encryption.iv});uses++;return staged;};
 const writer=sink();await streamHlsMp4(playlist,{writable:writer,fetchImpl:retryFetch,keyCache});assert.equal(writer.closed,true);assert.equal(writer.aborted,false);assert.equal(retryKeyRequests,0);assert.equal(uses,1);
 const size=Math.max(...writer.writes.map(chunk=>chunk.position+chunk.data.length)),mp4=Buffer.alloc(size);for(const chunk of writer.writes)mp4.set(chunk.data,chunk.position);
 const result=await describe(new Blob([mp4],{type:'video/mp4'}));assert.equal(result.tracks.find(track=>track.type==='video').n,150);assert.equal(result.tracks.find(track=>track.type==='audio').n,283);
});
test('late codec configuration change aborts the file transaction',async()=>{
 const f=await fixture(),other=await fixture('changed'),writer=sink();
 await assert.rejects(streamHlsMp4(f.playlist,{writable:writer,fetchImpl:u=>u.includes('001')?other.fetchImpl(u):f.fetchImpl(u)}),e=>e.code==='HLS_MP4_CONFIG_CHANGED'&&e.segmentIndex===2);
 assert.equal(writer.closed,false);assert.equal(writer.aborted,true);
});
test('late HTTP failure retains safe network stage and no partial file commits',async()=>{
 const f=await fixture(),writer=sink();
 await assert.rejects(streamHlsMp4(f.playlist,{writable:writer,fetchImpl:u=>u.includes('001')?new Response('PRIVATE',{status:403}):f.fetchImpl(u)}),e=>e.code==='HTTP_403'&&e.stage==='segment-fetch'&&e.segmentIndex===2&&e.bytesReceived>0&&!JSON.stringify(e).includes('PRIVATE'));
 assert.equal(writer.closed,false);assert.equal(writer.aborted,true);
});
test('cancel during a pending key fetch aborts that fetch and never commits',async()=>{
 const f=await fixture(),writer=sink(),controller=new AbortController();let keyAborted=false;
 const playlist=parsePlaylist(f.text.replace('#EXTINF:','#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:'),base);
 const fetchImpl=async(u,o)=>{
  if(u.endsWith('/key'))return new Promise((resolve,reject)=>{o.signal.addEventListener('abort',()=>{keyAborted=true;reject(o.signal.reason);},{once:true});setTimeout(()=>controller.abort(),5);});
  const plain=Buffer.from(await (await f.fetchImpl(u)).arrayBuffer()),cipher=createCipheriv('aes-128-cbc',Buffer.alloc(16,1),Buffer.alloc(16));return new Response(Buffer.concat([cipher.update(plain),cipher.final()]));
 };
 await assert.rejects(streamHlsMp4(playlist,{writable:writer,fetchImpl,signal:controller.signal}),{code:'CANCELED'});
 assert.equal(keyAborted,true);assert.equal(writer.closed,false);assert.equal(writer.aborted,true);
});
test('commit begins only after MP4 finalization and is not canceled mid-close',async()=>{
 const f=await fixture(),writer=sink(),controller=new AbortController();let commitSeen=false;
 writer.close=async()=>{assert.equal(commitSeen,true);assert.ok(writer.writes.length);controller.abort();await new Promise(r=>setTimeout(r,5));writer.closed=true;};
 await streamHlsMp4(f.playlist,{writable:writer,fetchImpl:f.fetchImpl,signal:controller.signal,onProgress:p=>{if(p.phase==='commit')commitSeen=true;}});
 assert.equal(writer.closed,true);assert.equal(writer.aborted,false);
});
test('fallback size, segment size and disk errors remain distinct',async()=>{
 const f=await fixture();await assert.rejects(assembleHlsMp4(f.playlist,{fetchImpl:f.fetchImpl,maxBytes:10000}),{code:'HLS_SIZE_LIMIT'});
 const writer=sink();await assert.rejects(streamHlsMp4(f.playlist,{writable:writer,fetchImpl:async()=>new Response(new Uint8Array(188),{headers:{'content-length':String(MAX_MP4_SEGMENT_BYTES+1)}})}),{code:'HLS_MP4_SEGMENT_LIMIT'});assert.equal(writer.closed,false);
 const broken=sink();broken.write=async()=>{throw Error('PRIVATE disk failure');};await assert.rejects(streamHlsMp4(f.playlist,{writable:broken,fetchImpl:f.fetchImpl}),e=>e.code==='HLS_FILE_WRITE'&&e.stage==='file-write'&&!JSON.stringify(e).includes('PRIVATE'));assert.equal(broken.closed,false);
});
