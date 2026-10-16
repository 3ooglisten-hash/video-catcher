import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {parsePlaylistResponse, assemble, loadPlaylist} from '../extension/hls-core.mjs';
import {failureDetails} from '../extension/hls-errors.mjs';
import {diagnostic} from '../extension/download-utils.mjs';

test('malformed playlist failures keep useful stable reasons and exclude server data',()=>{
  for (const [text,code] of [['private-token-url','HLS_NOT_PLAYLIST'],['','HLS_RESPONSE_EMPTY'],['#EXTM3U\n#EXTINF:2,','HLS_PLAYLIST_INCOMPLETE']]) {
    let failure;
    try { parsePlaylistResponse({text,url:'https://example.test/list.m3u8?secret=private-token-url',httpStatus:200,responseType:'text/plain'}); }
    catch(error) { failure=failureDetails(error); }
    assert.equal(failure.errorCode,code);
    assert.equal(failure.stage,'playlist-parse'); assert.equal(failure.httpStatus,200);
    assert.equal(JSON.stringify(failure).includes('private-token-url'),false);
  }
  const failure = failureDetails(new TypeError('Failed https://private.test?token=private-token-url'),'playlist-fetch');
  assert.equal(failure.errorCode,'NETWORK_FAILED');
  assert.equal(JSON.stringify(failure).includes('private-token-url'),false);
});

test('diagnostic contains recovery result and failure, without original URLs, cookies or page title',()=>{
  globalThis.chrome={runtime:{getManifest:()=>({version:'1.2.0'})}};
  const report=diagnostic({kind:'hls',url:'https://example.test/video.m3u8?token=private-token-url',title:'PRIVATE TITLE',contextRecovery:'CAPTURED',sourceDocument:{tabId:42,documentURL:'https://page.test/secret'},requestContext:{observed:true,referer:'https://page.test/private-token-url',origin:'https://page.test'}},'HLS_NOT_PLAYLIST','hls-buffer',{reason:'HLS 재생목록이 아닙니다.',stage:'playlist-parse',httpStatus:200});
  for(const secret of ['private-token-url','PRIVATE TITLE','page.test','42']) assert.equal(report.includes(secret),false);
  assert.equal(JSON.parse(report).routingContextCaptured,true);
  assert.equal(JSON.parse(report).contextRecovery,'CAPTURED');
});

test('segment errors retain index and HTTP details, playlist fetch distinguishes HTML from invalid HLS',async()=>{
  const server=http.createServer((req,res)=>{
    if(req.url==='/denied'){res.writeHead(403,{'Content-Type':'text/plain'});res.end('secret-server-text');return;}
    if(req.url==='/html'){res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<html>secret-server-text</html>');return;}
    res.end('not a playlist secret-server-text');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  // Keep local HTTP fixtures behind an explicitly injected test transport.
  const testFetch=(...args)=>fetch(...args);
  try {
    await assert.rejects(assemble({type:'media',segments:[{url:origin+'/denied'}],init:null},{fetchImpl:testFetch}),error=>{
      const report=failureDetails(error);
      assert.equal(report.errorCode,'HTTP_403');assert.equal(report.httpStatus,403);
      assert.equal(report.stage,'segment-fetch');assert.equal(report.segmentIndex,1);assert.equal(report.segmentCount,1);
      assert.equal(JSON.stringify(report).includes('secret-server-text'),false); return true;
    });
    await assert.rejects(loadPlaylist(origin+'/html',undefined,testFetch),error=>error.code==='HLS_HTML_RESPONSE' && error.stage==='playlist-fetch');
    await assert.rejects(loadPlaylist(origin+'/invalid',undefined,testFetch),error=>error.code==='HLS_NOT_PLAYLIST' && error.stage==='playlist-parse');
  } finally {await new Promise(resolve=>server.close(resolve));}
});
