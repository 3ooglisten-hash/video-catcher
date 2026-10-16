import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {parsePlaylist,assemble} from '../extension/hls-core.mjs';
import {streamHls} from '../extension/hls-stream.mjs';
import {archivePlan,streamHlsArchive,assembleHlsArchive} from '../extension/hls-archive.mjs';
const base='https://private.example/token-path/list.m3u8?token=secret';
const vod=body=>parsePlaylist('#EXTM3U\n'+body+'\n#EXT-X-ENDLIST',base);
const media='#EXTINF:1.25,private-title\na.ts?token=secret\n#EXT-X-DISCONTINUITY\n#EXTINF:2.5,\nb.ts';
const ts=n=>{const b=new Uint8Array(188*n).fill(n);for(let i=0;i<b.length;i+=188)b[i]=71;return b;};
function sink(){return {chunks:[],closed:false,aborted:false,async write(b){this.chunks.push(b.slice());},async close(){this.closed=true;},async abort(){this.aborted=true;this.chunks=[];}};}
function unzip(bytes){
 const code='import sys,io,zipfile,json,base64\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\nassert z.testzip() is None\nprint(json.dumps({n:base64.b64encode(z.read(n)).decode() for n in z.namelist()}))';
 const p=spawnSync(process.env.PYTHON_EXECUTABLE || 'python',['-c',code],{input:Buffer.from(bytes),maxBuffer:8*1024*1024});assert.equal(p.status,0,p.stderr?.toString() || p.error?.message);
 return Object.fromEntries(Object.entries(JSON.parse(p.stdout)).map(([k,v])=>[k,Buffer.from(v,'base64')]));
}
test('discontinuities, sequence number, durations and init changes survive local manifest generation',()=>{
 const p=vod('#EXT-X-DISCONTINUITY-SEQUENCE:7\n#EXT-X-MAP:URI="init.mp4?secret=1"\n#EXTINF:1.5,\na.m4s\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="init2.mp4?secret=2"\n#EXTINF:2,\nb.m4s\n#EXT-X-DISCONTINUITY');
 assert.equal(p.extension,'zip');assert.equal(p.discontinuityCount,2);assert.equal(p.segments[0].init.url.endsWith('init.mp4?secret=1'),true);assert.equal(p.segments[1].init.url.endsWith('init2.mp4?secret=2'),true);
 const plan=archivePlan(p),text=new TextDecoder().decode(plan.playlist);assert.equal(plan.pieces.length,4);assert.match(text,/#EXT-X-DISCONTINUITY-SEQUENCE:7/);assert.equal(text.match(/^#EXT-X-DISCONTINUITY$/gm).length,2);assert.match(text,/TARGETDURATION:2/);assert.ok(!/secret|private|https?:|token/.test(text));assert.equal(vod('#EXT-X-DISCONTINUITY-SEQUENCE:9\n#EXTINF:1,\na.ts').archive,false);
});
test('gap/skip/variables/iframe/encryption/live errors are distinct and never silently omitted',()=>{
 for(const [tag,code] of [['#EXT-X-GAP','HLS_GAP_UNSUPPORTED'],['#EXT-X-SKIP:SKIPPED-SEGMENTS=2','HLS_SKIP_UNSUPPORTED'],['#EXT-X-DEFINE:NAME="x",VALUE="secret"','HLS_VARIABLES_UNSUPPORTED'],['#EXT-X-I-FRAMES-ONLY','HLS_IFRAMES_UNSUPPORTED'],['#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"','HLS_ENCRYPTION_METHOD_UNSUPPORTED']])assert.throws(()=>vod(tag+'\n'+media),{code});
 assert.throws(()=>parsePlaylist('#EXTM3U\n'+media,base),{code:'HLS_LIVE_UNSUPPORTED'});
 for(const body of ['#EXT-X-DISCONTINUITY-SEQUENCE:-1\n'+media,media+'\n#EXT-X-DISCONTINUITY-SEQUENCE:2','#EXT-X-DISCONTINUITY-SEQUENCE:9007199254740991\n'+media])assert.throws(()=>vod(body),{code:'HLS_SEQUENCE_INVALID'});
 assert.throws(()=>vod('#EXT-X-MAP:URI="a"\n#EXTINF:1,\na.m4s\n#EXT-X-MAP:URI="b"\n#EXTINF:1,\nb.m4s'),{code:'HLS_INIT_CHANGED'});
});
test('discontinuous playlist cannot enter either ordinary concatenation path',async()=>{
 const p=vod(media),s=sink();await assert.rejects(assemble(p),{code:'HLS_ARCHIVE_REQUIRED'});await assert.rejects(streamHls(p,{writable:s}),{code:'HLS_ARCHIVE_REQUIRED'});assert.equal(s.aborted,true);assert.equal(s.closed,false);
});
test('streaming and buffered ZIP64 archives extract independently with CRC and exact TS bytes',async()=>{
 const p=vod(media),a=ts(60),b=ts(80),fetchImpl=async u=>new Response(u.includes('a.ts')?a:b,{headers:{'content-type':'image/jpeg'}});
 const s=sink();const result=await streamHlsArchive(p,{writable:s,fetchImpl});assert.equal(s.closed,true);assert.equal(result.entryCount,4);assert.equal(result.bytes,a.length+b.length);
 const actual=Buffer.concat(s.chunks),files=unzip(actual);assert.equal(result.archiveBytes,actual.length);assert.deepEqual(files['media/segment-00001.ts'],Buffer.from(a));assert.deepEqual(files['media/segment-00002.ts'],Buffer.from(b));assert.ok(!/secret|private.example|private-title/.test(files['playlist.m3u8'].toString()));
 const buffered=await assembleHlsArchive(p,{fetchImpl});assert.equal(buffered.type,'application/zip');assert.deepEqual(unzip(await buffered.arrayBuffer()),files);
});
test('fMP4 byte ranges and changed init are independent ZIP entries, never concatenated across transition',async()=>{
 const p=vod('#EXT-X-MAP:URI="combined",BYTERANGE="8@0"\n#EXTINF:1,\n#EXT-X-BYTERANGE:8@8\ncombined\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="combined",BYTERANGE="8@16"\n#EXTINF:1,\n#EXT-X-BYTERANGE:8@24\ncombined');
 const init=Buffer.from([0,0,0,8,102,116,121,112]),fragment=Buffer.from([0,0,0,8,109,111,111,102]);const ranges=[];
 const blob=await assembleHlsArchive(p,{fetchImpl:async(u,o)=>{const r=o.headers.Range;ranges.push(r);const start=Number(r.match(/\d+/)[0]);return new Response(start%16===0?init:fragment,{status:206,headers:{'content-range':`bytes ${start}-${start+7}/32`}});}});
 assert.deepEqual(ranges,['bytes=0-7','bytes=8-15','bytes=16-23','bytes=24-31']);const files=unzip(await blob.arrayBuffer());assert.equal(Object.keys(files).length,6);assert.deepEqual(files['media/init-00002.mp4'],init);assert.deepEqual(files['media/segment-00002.m4s'],fragment);assert.ok(!files['playlist.m3u8'].toString().includes('BYTERANGE'));
});
test('failed late segment, cancellation and bounded fallback never commit a partial archive',async()=>{
 const p=vod(media);for(const kind of ['http','html','short']){let calls=0;const s=sink();await assert.rejects(streamHlsArchive(p,{writable:s,fetchImpl:async()=>++calls===1?new Response(ts(10)):kind==='http'?new Response('denied',{status:403}):kind==='html'?new Response('<html>bad</html>'):new Response(ts(1),{headers:{'content-length':'999'}})}));assert.equal(s.closed,false);assert.equal(s.aborted,true);assert.equal(calls,2);}
 await assert.rejects(assembleHlsArchive(p,{maxBytes:2000,fetchImpl:async()=>new Response(ts(20))}),{code:'HLS_SIZE_LIMIT'});
 const controller=new AbortController(),s=sink();await assert.rejects(streamHlsArchive(p,{writable:s,signal:controller.signal,fetchImpl:async()=>new Response(ts(100)),onProgress:()=>controller.abort()}),{code:'CANCELED'});assert.equal(s.closed,false);assert.equal(s.aborted,true);
 const pre=new AbortController(),blocked=sink();let release;blocked.write=async()=>new Promise(r=>{release=r;});blocked.abort=async()=>{blocked.aborted=true;release();};const pending=streamHlsArchive(p,{writable:blocked,signal:pre.signal});await new Promise(r=>setTimeout(r,10));pre.abort();await assert.rejects(pending,{code:'CANCELED'});assert.equal(blocked.aborted,true);
});
