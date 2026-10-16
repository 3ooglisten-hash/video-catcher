const {launchExtensionContext}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const extension=path.resolve(process.env.EXTENSION_DIR || 'extension'),streamId='11111111-2222-3333-4444-555555555555';
const packets=Buffer.alloc(188*30,31);for(let i=0;i<30;i++)packets[i*188]=0x47;
const playlist='#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\npart.jpg\n#EXT-X-ENDLIST\n';
let context;const requests=[];
const server=http.createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store');
  const pathname=new URL(req.url,'http://fixture').pathname;
  requests.push({path:pathname,referer:req.headers.referer,method:req.method});
  if(pathname.endsWith('/playlist.html') || pathname.endsWith('/part.jpg')) {
    if(req.headers.referer!==`http://${req.headers.host}/source`) {res.writeHead(403,{'Content-Type':'text/html'});res.end('<html>Denied</html>');return;}
    res.setHeader('Content-Type',pathname.endsWith('.html')?'text/html':'image/jpeg');res.end(pathname.endsWith('.html')?playlist:packets);return;
  }
  res.setHeader('Content-Type','text/html; charset=utf-8');
  if(pathname==='/source') {
    res.end(`<!doctype html><title>HTML playlist fixture</title><h1>주소 감지 테스트</h1>
      <script id="videoPlayerConfig" type="application/json">${JSON.stringify({streamId,cdnHosts:[req.headers.host],playlistExt:'html',nativePrefix:'n/'})}</script>
      <video muted controls></video><script>
      const mediaSource=new MediaSource();document.querySelector('video').src=URL.createObjectURL(mediaSource);
      const xhr=new XMLHttpRequest();xhr.open('GET','/${streamId}/playlist.html?token=private-fixture');xhr.responseType='arraybuffer';
      xhr.onload=()=>{window.originalBytes=xhr.response.byteLength;};xhr.send();
      fetch('/unrelated.html');fetch('/other/playlist.html');fetch('/${streamId}/help.html');
      </script>`);return;
  }
  res.end('<!doctype html><p>ordinary HTML</p>');
});
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
  context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/discovery-profile-')),{
    executablePath:require('./runtime.cjs').executablePath,headless:true,
    args:[]
  });context.setDefaultTimeout(15000);
  const worker=context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');const ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
  const errors=[];context.on('page',page=>page.on('pageerror',error=>errors.push(error.message)));
  const source=await context.newPage();await source.goto(origin+'/source');await source.waitForFunction(()=>window.originalBytes>0);
  const sourceTab=await worker.evaluate(async origin=>(await chrome.tabs.query({})).find(tab=>tab.url===origin+'/source'),origin);
  const popup=await context.newPage();await popup.addInitScript(tab=>{const query=chrome.tabs.query.bind(chrome.tabs);chrome.tabs.query=options=>options.active?Promise.resolve([tab]):query(options);},sourceTab);
  await popup.goto(ext+'/popup.html');await popup.locator('.media-card').waitFor();
  const state=await worker.evaluate(async id=>(await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`],sourceTab.id);
  assert.equal(state.items.length,1);assert.equal(state.items[0].kind,'hls');assert.ok(state.items[0].url.includes('playlist.html?token=private-fixture'));
  assert.equal(state.items[0].title,'주소 감지 테스트');
  assert.equal(state.items[0].requestContext.referer,origin+'/source');assert.equal(state.frames['0'].blob,true);
  assert.equal(await source.evaluate(()=>window.originalBytes),Buffer.byteLength(playlist));
  assert.equal(requests.filter(r=>r.path.endsWith('/playlist.html') && r.path.includes(streamId)).length,1);
  console.log('PASS: blob player plus HTML-suffixed/text-html HLS detected; original XHR bytes unchanged and no probe requests');
  assert.equal(await popup.locator('#notice').isVisible(),false);
  await source.evaluate(()=>performance.clearResourceTimings());await popup.locator('#refresh').click();
  assert.equal(await popup.locator('.media-card').count(),1);
  await popup.evaluate(()=>{Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.report=text}});});
  await popup.locator('.support-details').evaluate(n=>n.open=true);await popup.locator('#detection-diagnostic').click();await popup.waitForFunction(()=>window.report);
  const report=JSON.parse(await popup.evaluate(()=>window.report));assert.equal(report.detectedHls,1);assert.equal(report.blobPlayers,1);assert.equal(report.configuredPlayers,1);assert.equal(report.playlistHints,1);
  assert.equal(JSON.stringify(report).includes('private-fixture'),false);assert.equal(JSON.stringify(report).includes(streamId),false);assert.equal(JSON.stringify(report).includes('주소 감지'),false);
  await popup.setViewportSize({width:410,height:700});await popup.screenshot({path:'work/html-discovery-v19.png',fullPage:true});
  console.log('PASS: unrelated HTML excluded; cleared resource timings retain discovered HLS; diagnostic contains no token/path/title');
  const event=context.waitForEvent('page');await popup.getByRole('button',{name:'저장 설정'}).click();const saved=await event;
  await saved.waitForURL('**/hls.html#*');await saved.waitForFunction(()=>!document.getElementById('start').disabled);
  await saved.evaluate(async()=>{const root=await navigator.storage.getDirectory();window.testFile=await root.getFileHandle('html-playlist.ts',{create:true});window.showSaveFilePicker=async()=>window.testFile;});
  await require('./original-save.cjs')(saved);await saved.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료') || document.getElementById('status').classList.contains('error'));
  assert.ok((await saved.locator('#status').textContent()).startsWith('저장 완료'),await saved.locator('#status').textContent());
  const savedBytes=Buffer.from(await saved.evaluate(async()=>Array.from(new Uint8Array(await (await window.testFile.getFile()).arrayBuffer()))));assert.ok(savedBytes.equals(packets));
  console.log('PASS: observed Referer retained for HTML playlist; detected HLS saved through real file writer with exact TS bytes');
  await saved.close();await popup.waitForFunction(async()=>!(await chrome.declarativeNetRequest.getSessionRules()).length);assert.deepEqual(errors,[]);
  console.log('PASS: request rules cleaned up and no browser script errors');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await context?.close();await new Promise(resolve=>server.close(resolve));});
