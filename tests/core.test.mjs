import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {httpURL, classify, fileName, totalSize} from '../extension/media.mjs';
import {parsePlaylist, attributes, assemble, loadPlaylist} from '../extension/hls-core.mjs';
const base = 'https://cdn.example/path/list.m3u8?auth=secret';
const media = (body, end = true) => `#EXTM3U\n#EXT-X-TARGETDURATION:5\n${body}\n${end ? '#EXT-X-ENDLIST' : ''}`;
test('only HTTP(S) media URLs; fragments removed and signed query retained', () => {
  assert.equal(httpURL('segment.ts?token=x#fragment', base), 'https://cdn.example/path/segment.ts?token=x');
  for (const url of ['javascript:alert(1)','file:///C:/test','data:x','blob:https://a/x','https://u:p@example.com/a']) assert.equal(httpURL(url), null);
});
test('media recognition excludes TS and fragmented MP4 pieces', () => {
  assert.equal(classify('https://a/v.m3u8?x=1'), 'hls');
  assert.equal(classify('https://a/opaque', 'video/mp4'), 'file');
  assert.equal(classify('https://a/opaque', 'application/dash+xml'), 'dash');
  assert.equal(classify('https://a/part.m4s', 'video/mp4'), null);
  assert.equal(classify('https://a/part.ts', 'video/mp2t'), null);
  assert.equal(classify('https://a/opaque', '', true), 'file');
});
test('download names are Windows safe, extension fixed and length bounded', () => {
  const name = fileName('../CON: test\\evil.exe', 'https://a/x.mp4');
  assert.equal(/[<>:"/\\|?*]/.test(name), false);
  assert.equal(name.includes('..'), false);
  assert.ok(name.endsWith('.mp4'));
  assert.equal(fileName('CON', 'https://a/a.webm'), '_CON.webm');
  assert.ok(fileName('가'.repeat(300), 'https://a/x').length < 100);
  assert.equal(fileName('영상', base, '', 'ts'), '영상.ts');
});
test('206 size uses full Content-Range size', () => {
  assert.equal(totalSize([{name:'Content-Range',value:'bytes 0-999/12345'},{name:'Content-Length',value:'1000'}]),12345);
});
test('master playlist preserves quoted codec lists, relative variants and audio grouping', () => {
  assert.equal(attributes('CODECS="avc1.4d,mp4a.40",BANDWIDTH=2').CODECS, 'avc1.4d,mp4a.40');
  const master = parsePlaylist('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="audio"\n720.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\n480.m3u8', base);
  assert.equal(master.variants[0].separateAudio, true);
  assert.equal(master.variants[1].separateAudio, false);
  assert.equal(master.variants[0].url, 'https://cdn.example/path/720.m3u8');
});
test('VOD segment order and duration', () => {
  const parsed = parsePlaylist(media('#EXTINF:2,\na.ts\n#EXTINF:3,\nb.ts?x=1'), base);
  assert.equal(parsed.duration, 5);
  assert.equal(parsed.extension, 'ts');
  assert.equal(parsed.segments[1].url, 'https://cdn.example/path/b.ts?x=1');
});
test('byteranges use previous segment only when URI matches', () => {
  const parsed = parsePlaylist(media('#EXTINF:1,\n#EXT-X-BYTERANGE:188@0\na.ts\n#EXTINF:1,\n#EXT-X-BYTERANGE:188\na.ts'), base);
  assert.deepEqual(parsed.segments[1].range, {start:188,end:375});
  assert.throws(() => parsePlaylist(media('#EXTINF:1,\n#EXT-X-BYTERANGE:188\na.ts'), base), /시작 위치/);
  assert.throws(() => parsePlaylist(media('#EXTINF:1,\n#EXT-X-BYTERANGE:188@0\na.ts\n#EXTINF:1,\n#EXT-X-BYTERANGE:188\nb.ts'), base), /시작 위치/);
});
test('fMP4 initialization map and changed map rejection', () => {
  assert.equal(parsePlaylist(media('#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\na.m4s'), base).extension, 'mp4');
  assert.throws(() => parsePlaylist(media('#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\na.m4s\n#EXT-X-MAP:URI="init2.mp4"\n#EXTINF:1,\nb.m4s'), base), /초기화 파일/);
});
test('encrypted/live/incomplete rejected; discontinuity requires an archive', () => {
  for (const method of ['SAMPLE-AES','SAMPLE-AES-CTR']) assert.throws(() => parsePlaylist(media(`#EXT-X-KEY:METHOD=${method},URI="k"\n#EXTINF:1,\na.ts`), base), /암호화/);
  assert.equal(parsePlaylist('#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI="k"\n#EXT-X-STREAM-INF:BANDWIDTH=1\na.m3u8', base).type,'master');
  assert.throws(() => parsePlaylist(media('#EXTINF:1,\na.ts', false), base), /라이브/);
  assert.equal(parsePlaylist(media('#EXTINF:1,\na.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:1,\nb.ts'), base).archive,true);
  assert.throws(() => parsePlaylist(media('#EXTINF:1,'), base), /완전하지/);
  assert.throws(() => parsePlaylist('<html>login</html>', base), /재생목록이 아닙니다/);
});
test('actual HTTP: assembly order, redirects, exact ranges, limit, HTML and cancellation', async () => {
  const packetA = Buffer.alloc(188, 11); packetA[0] = 0x47;
  const packetB = Buffer.alloc(188, 22); packetB[0] = 0x47;
  const all = Buffer.concat([packetA, packetB]);
  const server = http.createServer((req,res) => {
    if (req.url === '/redirect') { res.writeHead(302, {Location:'/sub/list.m3u8'}); res.end(); return; }
    if (req.url === '/sub/list.m3u8') { res.end(media('#EXTINF:1,\n../a.ts\n#EXTINF:1,\n../b.ts')); return; }
    if (req.url === '/html') { res.setHeader('content-type','text/html'); res.end('<html>sign in</html>'); return; }
    if (req.url === '/range') {
      const [,start,end] = req.headers.range.match(/bytes=(\d+)-(\d+)/);
      res.writeHead(206, {'Content-Range':`bytes ${start}-${end}/${all.length}`}); res.end(all.subarray(+start,+end+1)); return;
    }
    res.end(req.url === '/b.ts' ? packetB : packetA);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  // Explicit test transport bypasses the extension-only SSRF guard; browser
  // security behavior is exercised by network-security-browser-test.cjs.
  const testFetch=(...args)=>fetch(...args);
  try {
    const playlist = await loadPlaylist(url + '/redirect',undefined,testFetch);
    const progress = [];
    const blob = await assemble(playlist, {fetchImpl:testFetch,onProgress: p => progress.push(p)});
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), all);
    assert.equal(progress.at(-1).completed, 2);
    assert.equal(playlist.segments[0].url, url + '/a.ts');
    const ranged = parsePlaylist(media('#EXTINF:1,\n#EXT-X-BYTERANGE:188@0\nrange\n#EXTINF:1,\n#EXT-X-BYTERANGE:188\nrange'), url + '/p.m3u8');
    assert.deepEqual(Buffer.from(await (await assemble(ranged,{fetchImpl:testFetch})).arrayBuffer()), all);
    await assert.rejects(assemble(playlist, {fetchImpl:testFetch,maxBytes: 200}), /용량 제한/);
    await assert.rejects(loadPlaylist(url + '/html',undefined,testFetch), {code:'HLS_HTML_RESPONSE',bodyKind:'html'});
    const wrongRange = parsePlaylist(media('#EXTINF:1,\n#EXT-X-BYTERANGE:188@0\na.ts'), url + '/p.m3u8');
    await assert.rejects(assemble(wrongRange,{fetchImpl:testFetch}), /바이트 범위/);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(assemble(playlist, {signal:controller.signal,fetchImpl:testFetch}), {name:'AbortError'});
  } finally { await new Promise(resolve => server.close(resolve)); }
});
