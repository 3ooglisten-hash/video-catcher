const {launchExtensionContext}=require('./runtime.cjs');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const extension = path.resolve(process.env.EXTENSION_DIR || 'extension');
const executable = require('./runtime.cjs').executablePath;
const packetA = Buffer.alloc(188 * 3, 10), packetB = Buffer.alloc(188 * 3, 20);
for (const packet of [packetA, packetB]) for (let i=0;i<3;i++) packet[i*188]=0x47;
const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1,\na.ts\n#EXTINF:1,\nb.ts\n#EXT-X-ENDLIST\n';
const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360\nvod.m3u8\n';
let webm = Buffer.alloc(0);
const server = http.createServer((req,res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (process.env.REQUIRE_CONTEXT === '1' && (req.url === '/video' || req.url === '/clip.webm' || req.url.endsWith('.m3u8') || req.url.endsWith('.ts'))) {
    const expected = `http://${req.headers.host}/${req.url === '/clip.webm' ? 'frame' : ''}`;
    if (req.headers.referer !== expected) { res.writeHead(403, {'Content-Type':'text/plain'}); res.end('Missing original player Referer'); return; }
  }
  if (req.url === '/video' || req.url === '/clip.webm') { res.setHeader('Content-Type','video/webm'); res.end(webm); return; }
  if (req.url.endsWith('.m3u8')) { res.setHeader('Content-Type','application/vnd.apple.mpegurl'); res.end(req.url === '/master.m3u8' ? master : playlist); return; }
  if (req.url === '/a.ts' || req.url === '/b.ts') { res.setHeader('Content-Type','video/mp2t'); res.end(req.url === '/a.ts' ? packetA : packetB); return; }
  res.setHeader('Content-Type','text/html; charset=utf-8');
  if (req.url === '/frame') { res.end('<html><title>프레임 영상</title><video src="/clip.webm" controls preload="auto"></video></html>'); return; }
  if (req.url === '/empty') { res.end('<html><title>Empty page</title><p>No media</p></html>'); return; }
  res.end('<!doctype html><html lang="ko"><title>샘플 영상 · 저장 테스트</title><h1>테스트 영상</h1><video muted controls autoplay loop src="/video"></video><iframe src="/frame"></iframe><script>fetch("/master.m3u8").then(r=>r.text()).then(()=>fetch("/vod.m3u8")).then(r=>r.text()).then(()=>Promise.all(["/a.ts","/b.ts"].map(u=>fetch(u).then(r=>r.body?.cancel()))))</script></html>');
});
let context, debugWorker;
(async () => {
  await fs.mkdir(path.resolve('work/downloads'), {recursive:true});
  await new Promise(resolve => server.listen(0,'127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const profile = await fs.mkdtemp(path.resolve('work/test-profile-'));
  context = await launchExtensionContext(profile, {
    executablePath: executable, headless:true, acceptDownloads:true,
    downloadsPath: path.resolve('work/downloads'), viewport:{width:1000,height:800},
    args:['--autoplay-policy=no-user-gesture-required']
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  debugWorker = worker;
  await worker.evaluate(() => {
    globalThis.testRequests = [];
    chrome.webRequest.onBeforeSendHeaders.addListener(d => {
      globalThis.testRequests.push({path:new URL(d.url).pathname,type:d.type,tabId:d.tabId,initiator:d.initiator,referer:d.requestHeaders?.find(h=>h.name.toLowerCase()==='referer')?.value});
    }, {urls:['http://127.0.0.1/*']}, ['requestHeaders','extraHeaders']);
  });
  const extensionOrigin = `chrome-extension://${worker.url().split('/')[2]}`;
  const errors = [];
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  const generator = await context.newPage();
  const encoded = await generator.evaluate(async () => {
    const canvas = document.createElement('canvas'); canvas.width=320; canvas.height=180;
    const ctx = canvas.getContext('2d');
    const recorder = new MediaRecorder(canvas.captureStream(12), {mimeType:'video/webm;codecs=vp8'});
    const chunks = [];
    const complete = new Promise(resolve => { recorder.ondataavailable = event => chunks.push(event.data); recorder.onstop=resolve; });
    recorder.start();
    for (let i=0;i<16;i++) { ctx.fillStyle='#276c50';ctx.fillRect(0,0,320,180);ctx.fillStyle='white';ctx.fillRect(15+i*12,60,30,30); await new Promise(resolve=>setTimeout(resolve,85)); }
    recorder.stop(); await complete;
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
  });
  webm = Buffer.from(encoded);
  await generator.close();
  const target = await context.newPage();
  await target.goto(origin);
  await target.locator('video').evaluate(video => video.play());
  await target.waitForFunction(() => document.querySelector('video').currentTime > 0);
  const tab = await worker.evaluate(async origin => (await chrome.tabs.query({})).find(tab => tab.url?.startsWith(origin)), origin);
  let state;
  for (let i=0;i<30;i++) {
    state = await worker.evaluate(async id => (await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`], tab.id);
    if (state?.items.length >= 4) break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.ok(state.items.some(v=>v.url.endsWith('/video') && v.kind==='file'), 'MIME-only URL detected');
  assert.ok(state.items.some(v=>v.url.endsWith('/clip.webm')), 'iframe media detected');
  assert.ok(state.items.some(v=>v.url.endsWith('/master.m3u8') && v.kind==='hls'), 'HLS network detected');
  console.log('PASS: extension loaded; real WebM playback, iframe and network HLS detection');
  await worker.evaluate(() => { const download = chrome.downloads.download.bind(chrome.downloads); chrome.downloads.download = options => download({...options,saveAs:false}); });
  const cdp = await context.newCDPSession(target);
  await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:path.resolve('work/downloads'),eventsEnabled:true});
  const popup = await context.newPage();
  await popup.addInitScript(tab => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = details => details.active ? Promise.resolve([tab]) : query(details);
  }, tab);
  await popup.goto(extensionOrigin+'/popup.html');
  await popup.waitForSelector('.media-card');
  assert.equal(await popup.locator('.media-card').count(), 4);
  await popup.setViewportSize({width:410,height:590});
  await popup.screenshot({path:path.resolve('work/popup-preview.png'), fullPage:true});
  const filePageEvent=context.waitForEvent('page');
  await popup.locator('.media-card[data-id="'+state.items.find(i=>i.url.endsWith('/video')).id+'"]').getByRole('button',{name:'저장 설정'}).click();
  const filePage=await filePageEvent;
  await filePage.waitForURL('**/file.html#*');
  await filePage.waitForFunction(()=>!document.getElementById('start').disabled);
  await filePage.evaluate(async()=>{
    const root=await navigator.storage.getDirectory();
    globalThis.testFile=await root.getFileHandle('test.webm',{create:true});
    window.showSaveFilePicker=async()=>globalThis.testFile;
  });
  await filePage.getByRole('button',{name:'저장 시작'}).click();
  await filePage.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료') || document.getElementById('status').classList.contains('error'));
  assert.ok((await filePage.locator('#status').textContent()).startsWith('저장 완료'), await filePage.locator('#status').textContent());
  const streamed=await filePage.evaluate(async()=>Array.from(new Uint8Array(await (await globalThis.testFile.getFile()).arrayBuffer())));
  assert.ok(Buffer.from(streamed).equals(webm),'streaming file API saved complete WebM');
  console.log('PASS: original player context preserved; streamed WebM saved through real file writer');
  await filePage.evaluate(()=>{const download=chrome.downloads.download.bind(chrome.downloads);chrome.downloads.download=options=>download({...options,saveAs:false});});
  await filePage.locator('#save-method').evaluate(n=>n.open=true);await filePage.getByRole('button',{name:'대체 저장 · 최대 512 MiB'}).click();
  await filePage.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료') || document.getElementById('status').classList.contains('error'));
  assert.ok((await filePage.locator('#status').textContent()).startsWith('저장 완료'), await filePage.locator('#status').textContent());
  const download=await worker.evaluate(async()=> (await chrome.downloads.search({orderBy:['-startTime'],limit:1}))[0]);
  assert.equal(download.state,'complete');
  assert.ok((await fs.readFile(download.filename)).equals(webm),'fallback saved complete WebM');
  await filePage.screenshot({path:path.resolve('work/file-preview.png'),fullPage:true});
  console.log('PASS: buffered fallback saved real WebM bytes with browser download completion');
  if(process.env.REQUIRE_CONTEXT==='1') {
    const untouched=await target.evaluate(()=>fetch('/video',{referrerPolicy:'no-referrer'}).then(r=>r.status));
    assert.equal(untouched,403,'ordinary page request not modified by extension rule');
    const helper=await context.newPage();await helper.goto(extensionOrigin+'/help.html');
    const otherTab=await helper.evaluate(url=>fetch(url).then(r=>r.status),origin+'/video');
    assert.equal(otherTab,403,'unrelated extension tab request not modified');await helper.close();
    console.log('PASS: request context rules are isolated to the specific download tab');
  }
  const newPage = context.waitForEvent('page');
  await popup.locator('.media-card').filter({has:popup.locator('.format', {hasText:'HLS'})}).nth(0).getByRole('button',{name:'저장 설정'}).click();
  const hls = await newPage;
  await hls.waitForURL('**/hls.html#*');
  await hls.waitForFunction(() => !document.getElementById('start').disabled);
  assert.equal(await hls.locator('#quality option').first().textContent(),'640x360 · 1.0 Mbps');
  await hls.evaluate(() => { const download = chrome.downloads.download.bind(chrome.downloads); chrome.downloads.download = options => download({...options,saveAs:false}); });
  await require('./original-save.cjs')(hls,true);
  await hls.waitForFunction(() => document.getElementById('status').textContent.startsWith('저장 완료'));
  const combined = await worker.evaluate(async () => (await chrome.downloads.search({orderBy:['-startTime'],limit:1}))[0]);
  assert.equal(combined.state,'complete');
  assert.ok((await fs.readFile(combined.filename)).equals(Buffer.concat([packetA,packetB])), 'saved HLS matches ordered segment bytes');
  await hls.screenshot({path:path.resolve('work/hls-preview.png'),fullPage:true});
  console.log('PASS: HLS quality selection, ordered assembly, real Blob download and completion');
  await filePage.close();await hls.close();
  await new Promise(resolve=>setTimeout(resolve,150));
  assert.equal((await worker.evaluate(()=>chrome.declarativeNetRequest.getSessionRules())).length,0);
  console.log('PASS: temporary header rules removed when download tabs close');
  await target.locator('video').evaluate(video => video.remove());
  await new Promise(resolve=>setTimeout(resolve,500));
  const afterRemoval = await worker.evaluate(async id => (await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`],tab.id);
  assert.equal(afterRemoval.items.find(v=>v.url.endsWith('/video')).playing,false);
  console.log('PASS: removed players do not keep a stale playing indicator');
  await target.goto(origin+'/empty');
  await new Promise(resolve=>setTimeout(resolve,500));
  const cleared = await worker.evaluate(async id => (await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`],tab.id);
  assert.equal(cleared.items.length,0);
  await target.close();
  await new Promise(resolve=>setTimeout(resolve,100));
  const removed = await worker.evaluate(async id => (await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`],tab.id);
  assert.equal(removed,undefined);
  console.log('PASS: navigation clears old media; closing tab removes session data');
  assert.deepEqual(errors,[]);
  console.log('PASS: no browser page JavaScript errors');
})().catch(async error => {
  console.error(error);
  if (debugWorker) console.log(JSON.stringify(await debugWorker.evaluate(async () => ({requests:globalThis.testRequests, rules:await chrome.declarativeNetRequest.getSessionRules(), contexts:Object.values(await chrome.storage.session.get(null)).flatMap(v=>(v.items||[]).map(i=>({path:new URL(i.url).pathname, context:i.requestContext})))}))));
  process.exitCode=1;
}).finally(async () => {
  await context?.close();
  await new Promise(resolve=>server.close(resolve));
});
