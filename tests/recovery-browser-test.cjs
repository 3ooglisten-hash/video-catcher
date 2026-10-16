const originalSave=require('./original-save.cjs');
const {launchExtensionContext}=require('./runtime.cjs');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const extension = path.resolve(process.env.EXTENSION_DIR || 'extension');
const executablePath = require('./runtime.cjs').executablePath;
const packet = Buffer.alloc(188 * 3, 10);
for (let i=0; i<3; i++) packet[i*188] = 0x47;
const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST\n';
const requests = [];
let missingHeader = 0;
let delayedRead = false;
const server = http.createServer((req,res) => {
  const route = req.url.split('?')[0];
  res.setHeader('Cache-Control','no-store');
  requests.push({route,referer:req.headers.referer});
  if (route.endsWith('.m3u8') || route.endsWith('.ts')) {
    if (req.headers.referer !== `http://${req.headers.host}/frame`) {
      missingHeader++; res.writeHead(403); res.end('missing header'); return;
    }
    if (route === '/html.m3u8') { res.setHeader('Content-Type','text/html'); res.end('<html>Server text private-secret-987</html>'); return; }
    if (route === '/denied.m3u8') { res.writeHead(403); res.end('private-secret-987'); return; }
    res.setHeader('Content-Type',route.endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl');
    if (delayedRead && route === '/vod.m3u8') { delayedRead = false; setTimeout(()=>res.end(playlist),800); return; }
    res.end(route.endsWith('.ts') ? packet : playlist); return;
  }
  res.setHeader('Content-Type','text/html; charset=utf-8');
  if (route === '/frame') res.end('<html><script>fetch("/vod.m3u8?token=private-secret-987").then(r=>r.text())</script></html>');
  else res.end('<html><title>Request recovery fixture</title><iframe src="/frame"></iframe></html>');
});
let context;
(async () => {
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  context = await launchExtensionContext(await fs.mkdtemp(path.resolve('work/recovery-profile-')), {
    executablePath, headless:true, acceptDownloads:true,
    args:[]
  });
  let worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  context.setDefaultTimeout(15000);
  const extensionOrigin = worker.url().slice(0,worker.url().lastIndexOf('/'));
  const target = await context.newPage(); await target.goto(origin);
  console.log('Fixture loaded');
  await target.frames().find(f=>f.url() === origin+'/frame').waitForFunction(() => performance.getEntriesByType('resource').some(e=>e.name.includes('vod.m3u8')));
  const tab = await worker.evaluate(async origin => (await chrome.tabs.query({})).find(t=>t.url?.startsWith(origin)),origin);
  const helper = await context.newPage(); await helper.goto(extensionOrigin+'/help.html');
  // Stop the actual worker to clear its transient recentContexts map. Storage-only
  // clearing no longer simulates a missed event in v1.9+.
  const cdp=await context.newCDPSession(helper);await cdp.send('ServiceWorker.enable');
  await require('./stop-worker.cjs')(cdp,extensionOrigin+'/background.js');
  await helper.evaluate(()=>chrome.runtime.sendMessage({type:'LIST',tabId:-1}));
  worker=context.serviceWorkers().find(w=>w.url()===extensionOrigin+'/background.js') || await context.waitForEvent('serviceworker');
  // Clear only extension state, leaving the already-loaded player and resource
  // history intact. Re-scan reproduces detection after a missed network event.
  await worker.evaluate(id => chrome.storage.session.set({[`tab:${id}`]:{items:[],frames:{}}}),tab.id);
  await helper.evaluate(tabId => chrome.runtime.sendMessage({type:'SCAN',tabId}),tab.id);
  await helper.waitForFunction(async id => (await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`]?.items.length > 0,tab.id);
  const item = await worker.evaluate(async id => (await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`].items.find(i=>i.url.includes('vod.m3u8')),tab.id);
  assert.equal(item.requestContext,undefined);
  assert.ok(item.sourceDocument.frameId > 0,'source is iframe, not top page');
  const before = requests.filter(r=>r.route === '/vod.m3u8').length;
  const openJob = async itemId => {
    const event = context.waitForEvent('page');
    const reply = await helper.evaluate(({tabId,id}) => chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:itemId});
    assert.equal(reply.ok,true,reply.error);
    const page = await event; await page.waitForURL('**/hls.html#*');
    await page.waitForFunction(() => !document.getElementById('start').disabled || document.getElementById('status').classList.contains('error'));
    return page;
  };
  const page = await openJob(item.id);
  assert.equal(await page.locator('#start').isDisabled(),false,await page.locator('#status').textContent());
  const job = await page.evaluate(async () => (await chrome.storage.session.get(`job:${location.hash.slice(1)}`))[`job:${location.hash.slice(1)}`]);
  assert.equal(job.contextRecovery,'CAPTURED');
  assert.equal(job.requestContext.referer,origin+'/frame');
  assert.equal(requests.filter(r=>r.route === '/vod.m3u8').length-before,1,'recovered media playlist is reused without a second fetch');
  assert.equal(missingHeader,0);
  console.log('PASS: history-only HLS detection recovers original iframe Referer, reuses one manifest request');
  await page.evaluate(() => { const download = chrome.downloads.download.bind(chrome.downloads); chrome.downloads.download = options=>download({...options,saveAs:false}); });
  const downloadEvent = page.waitForEvent('download');
  await page.locator('#save-method').evaluate(n=>n.open=true);await originalSave(page,true);
  const download = await downloadEvent;
  await download.saveAs(path.resolve('work/recovered-hls.ts'));
  await page.waitForFunction(() => document.getElementById('status').textContent.startsWith('저장 완료'));
  assert.ok((await fs.readFile('work/recovered-hls.ts')).equals(packet));
  assert.equal(missingHeader,0);
  console.log('PASS: recovered context applied to segment request and complete HLS bytes saved');
  await page.close();
  await worker.evaluate(async id => {
    const key=`tab:${id}`, state=(await chrome.storage.session.get(key))[key];
    delete state.items.find(i=>i.url.includes('vod.m3u8')).requestContext;
    await chrome.storage.session.set({[key]:state});
  },tab.id);
  delayedRead = true;
  const closingEvent = context.waitForEvent('page');
  await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:item.id});
  const closing = await closingEvent;
  await closing.waitForURL('**/hls.html#*');
  const closingId = closing.url().split('#')[1];
  while (delayedRead) await new Promise(resolve=>setTimeout(resolve,10));
  await closing.close();
  await helper.waitForFunction(async id => !(await chrome.storage.session.get(`job:${id}`))[`job:${id}`],closingId);
  assert.equal((await worker.evaluate(()=>chrome.declarativeNetRequest.getSessionRules())).length,0);
  console.log('PASS: closing during recovery leaves no orphan job or header rules');
  const frame = target.frames().find(f=>f.url() === origin+'/frame');
  for (const [name,code,status] of [['html','HLS_HTML_RESPONSE',200],['denied','HTTP_403',403]]) {
    await frame.evaluate(name=>fetch(`/${name}.m3u8?token=private-secret-987`).then(r=>r.text()),name);
    await helper.waitForFunction(async ({id,name}) => (await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`].items.some(i=>i.url.includes(name+'.m3u8')),{id:tab.id,name});
    const bad = await worker.evaluate(async ({id,name}) => (await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`].items.find(i=>i.url.includes(name+'.m3u8')),{id:tab.id,name});
    const failed = await openJob(bad.id);
    const report = await failed.locator('#diagnostic-text').textContent();
    const parsed = JSON.parse(report);
    assert.equal(parsed.errorCode,code); assert.equal(parsed.httpStatus,status);
    assert.equal(parsed.stage,'playlist-fetch'); assert.ok(parsed.reason.length > 10);
    assert.equal(report.includes('private-secret'),false);
    assert.equal(report.includes('/frame'),false);
    assert.equal(await failed.locator('#start').isDisabled(),true);
    assert.equal(await failed.locator('#retry').isVisible(),true);
    if (name === 'html') await failed.screenshot({path:path.resolve('work/hls-error-v12.png'),fullPage:true});
    await failed.close();
    console.log(`PASS: ${code} reports visible reason, HTTP status and stage without tokens or response body`);
  }
  await target.goto(origin+'/new-document');
  // A stale job must never inject recovery into the new document at frame 0.
  const staleId = crypto.randomUUID();
  await worker.evaluate(({id,item})=>chrome.storage.session.set({[`job:${id}`]:{kind:'hls',url:item.url,sourceDocument:item.sourceDocument,title:'stale'}}),{id:staleId,item});
  const stale = await context.newPage(); await stale.goto(extensionOrigin+'/hls.html#'+staleId);
  await stale.waitForFunction(()=>document.getElementById('status').classList.contains('error'));
  const staleReport = JSON.parse(await stale.locator('#diagnostic-text').textContent());
  assert.equal(staleReport.contextRecovery,'SOURCE_UNAVAILABLE');
  assert.equal(staleReport.errorCode,'SOURCE_FRAME_GONE');
  assert.equal(staleReport.firstAttempt.errorCode,'LOCAL_NETWORK_BLOCKED');
  console.log('PASS: document-bound recovery rejects navigation to a different page');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await context?.close();await new Promise(resolve=>server.close(resolve));});
