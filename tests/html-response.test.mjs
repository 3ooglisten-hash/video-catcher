import test from 'node:test';
import assert from 'node:assert/strict';
import {loadPlaylist,parsePlaylistResponse,assemble} from '../extension/hls-core.mjs';
const text='#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST\n';
test('valid HLS with HTML MIME is parsed in both fetch and original-page response paths',async()=>{
  const playlist=await loadPlaylist('https://video.test/list.m3u8',undefined,async()=>new Response(text,{headers:{'Content-Type':'text/html'}}));
  assert.equal(playlist.segments.length,1);
  assert.equal(parsePlaylistResponse({text,responseType:'text/html',url:'https://video.test/list.m3u8'}).segments.length,1);
});
test('HTML MIME never substitutes for TS/MP4 content validation',async()=>{
  const packet=new Uint8Array(188);packet[0]=0x47;
  const playlist={type:'media',segments:[{url:'https://video.test/part.ts'}],init:null};
  const result=await assemble(playlist,{fetchImpl:async()=>new Response(packet,{headers:{'content-type':'text/html'}})});
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()),packet);
  for(const type of ['text/html','application/vnd.apple.mpegurl','video/mp2t']) {
    const fetchImpl=async()=>new Response('<!-- notice -->\n<!DOCTYPE html><html><script>doNotExecute()</script></html>',{headers:{'content-type':type}});
    await assert.rejects(loadPlaylist('https://video.test/list.m3u8',undefined,fetchImpl),{code:'HLS_HTML_RESPONSE',bodyKind:'html'});
    await assert.rejects(assemble(playlist,{fetchImpl}),{code:'HLS_HTML_RESPONSE',bodyKind:'html'});
  }
  await assert.rejects(assemble(playlist,{fetchImpl:async()=>new Response('arbitrary text',{headers:{'content-type':'text/html'}})}),{code:'HLS_TS_FORMAT'});
});
