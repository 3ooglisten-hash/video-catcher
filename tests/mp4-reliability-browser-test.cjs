const {launchExtensionContext}=require('./runtime.cjs');
const startSave=require('./start-save.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const kinds=['good','flaky','cut','exhausted','backoff','denied','cooldown','duration'],counts=new Map(),results=[],errors=[];
let context;
const server=http.createServer(async(req,res)=>{
 try{
  const [kind,name]=new URL(req.url,'http://fixture').pathname.slice(1).split('/');res.setHeader('Cache-Control','no-store');
  if(!kinds.includes(kind)){res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Local synthetic tests</title><script>Promise.all('+JSON.stringify(kinds)+'.map(k=>fetch("/"+k+"/list.m3u8").then(r=>r.text()))).then(()=>window.__fixtureReady=true)</script>');return;}
  if(name==='list.m3u8'){
   let text=await fs.readFile('tests/fixtures/mp4/ts/list.m3u8','utf8');
   if(kind==='duration')text=text.replace('#EXTINF:2.000000,\npart-002.ts','#EXTINF:20.000000,\npart-002.ts');
   res.setHeader('Content-Type','application/vnd.apple.mpegurl');res.end(text);return;
  }
  const key=kind+'/'+name,n=(counts.get(key)||0)+1;counts.set(key,n);
  if(name==='part-001.ts'){
   if(['exhausted','backoff'].includes(kind)||(kind==='flaky'&&n<=2)){res.writeHead(503);res.end('fixture unavailable PRIVATE');return;}
   if(kind==='denied'){res.writeHead(403);res.end('fixture PRIVATE');return;}
   if(kind==='cooldown'){res.writeHead(429,{'Retry-After':'60'});res.end();return;}
  }
  const bytes=await fs.readFile(path.join('tests/fixtures/mp4/ts',name));res.setHeader('Content-Type','video/mp2t');res.setHeader('Content-Length',bytes.length);
  if(kind==='cut'&&name==='part-001.ts'&&n===1){res.write(bytes.subarray(0,12000));setTimeout(()=>res.destroy(),35);return;}
  res.end(bytes);
 }catch(e){res.writeHead(500);res.end();}
});
const log=message=>{results.push(message);console.log('PASS: '+message);};
(async()=>{
 await fs.mkdir('work',{recursive:true});await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 const profile=await fs.mkdtemp(path.resolve('work/reliability-profile-'));
 context=await launchExtensionContext(profile,{headless:true,acceptDownloads:true});context.setDefaultTimeout(20000);
 context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
 const browser=/msedge/i.test(process.env.BROWSER_EXECUTABLE||'')?'edge':'chrome',out=path.resolve('work/reliability-output/'+browser);await fs.mkdir(out,{recursive:true});
 const worker=context.serviceWorkers()[0],ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
 const source=await context.newPage();await source.goto(origin+'/source');const helper=await context.newPage();await helper.goto(ext+'/help.html');
 await source.waitForFunction(()=>window.__fixtureReady===true);
 const tab=await helper.evaluate(async url=>(await chrome.tabs.query({})).find(t=>t.url===url),origin+'/source');
 await helper.waitForFunction(async({id,count})=>(await chrome.storage.session.get('tab:'+id))['tab:'+id]?.items.length>=count,{id:tab.id,count:kinds.length});
 async function open(kind){
  const item=await helper.evaluate(async({id,kind})=>(await chrome.storage.session.get('tab:'+id))['tab:'+id].items.find(i=>new URL(i.url).pathname==='/'+kind+'/list.m3u8'),{id:tab.id,kind});
  const event=context.waitForEvent('page');await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:item.id});const p=await event;await p.waitForURL('**/hls.html#*');await p.waitForFunction(()=>!document.getElementById('start').disabled);
  await p.setViewportSize({width:880,height:1000});
  await p.evaluate(async()=>{
   const root=await navigator.storage.getDirectory();window.testFile=await root.getFileHandle('reliability.mp4',{create:true});const w=await testFile.createWritable();await w.write('keep-existing');await w.close();window.abortCalls=0;window.closeCalls=0;window.codecCalls=[];
   for(const n of ['VideoEncoder','AudioEncoder','VideoDecoder','AudioDecoder'])window[n]=class{constructor(){codecCalls.push(n);throw Error('Codec APIs forbidden');}static isConfigSupported(){codecCalls.push(n);throw Error('Codec APIs forbidden');}};
   window.showSaveFilePicker=async options=>({name:options.suggestedName,async getFile(){
    if(window.holdInspection)await new Promise(r=>window.releaseInspection=r);
    if(window.failInspection)throw new DOMException('PRIVATE file unavailable','NotReadableError');
    if(window.corruptInspection){window.corruptInspection=false;const bytes=new Uint8Array(await (await testFile.getFile()).arrayBuffer());bytes[15000]^=64;const w=await testFile.createWritable();await w.write(bytes);await w.close();}
    return testFile.getFile();
   },async createWritable(){const w=await testFile.createWritable();return {write:c=>w.write(c),async close(){closeCalls++;await w.close();},async abort(){abortCalls++;await w.abort();}};}});
   Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.reportText=text}});
  });return p;
 }
 const state=p=>p.locator('#task-state').getAttribute('data-state');
 const settle=async p=>{
  try{return await p.waitForFunction(()=>['complete','warning','error','canceled','reconnect'].includes(document.getElementById('task-state').dataset.state));}
  catch(error){
   const state=await p.evaluate(()=>({url:location.href,state:document.getElementById('task-state').dataset.state,status:document.getElementById('status').textContent,progress:document.getElementById('progress').value,diagnostic:document.getElementById('diagnostic-text').textContent})).catch(e=>({pageError:e.message}));
   console.error('SETTLE_TIMEOUT '+JSON.stringify({state,counts:Object.fromEntries(counts)}));
   await p.screenshot({path:path.join(out,'state-timeout.png'),fullPage:true}).catch(()=>{});
   throw error;
  }
 };
 const read=p=>p.evaluate(async()=>Array.from(new Uint8Array(await (await testFile.getFile()).arrayBuffer())));
 async function report(p){await p.locator('#diagnostic').click();return JSON.parse(await p.evaluate(()=>reportText));}
 for(const kind of ['flaky','cut']){
  const p=await open(kind);await p.locator('#save-title').fill('재시도와 검사 합성 영상');await startSave(p);
  await p.waitForFunction(()=>document.getElementById('task-state').dataset.state==='retrying');assert.equal(await p.locator('#cancel').isEnabled(),true);assert.notEqual(await p.locator('#progress').getAttribute('value'),'100');
  if(kind==='flaky')await p.screenshot({path:path.join(out,'retrying.png'),fullPage:true});
  await settle(p);assert.equal(await state(p),'complete',await p.locator('#status').textContent());
  assert.equal(counts.get(kind+'/part-000.ts'),1);assert.equal(counts.get(kind+'/part-001.ts'),kind==='flaky'?3:2);assert.equal(counts.get(kind+'/part-002.ts'),1);
  const d=await report(p);assert.equal(d.inspectionStatus,'passed');assert.equal(d.retryTotal,kind==='flaky'?2:1);assert.equal(d.checkedPackets,433);assert.equal(d.maxTimelineGapMs,0);assert.equal(d.errorCode,'');assert.ok(!JSON.stringify(d).includes('PRIVATE'));
  assert.match(await p.locator('#inspection-summary').textContent(),/저장된 파일을 다시 읽어 검사/);assert.deepEqual(await p.evaluate(()=>codecCalls),[]);assert.equal(await p.evaluate(()=>abortCalls),0);
  await fs.writeFile(path.join(out,kind+'.mp4'),Buffer.from(await read(p)));await p.screenshot({path:path.join(out,kind+'-verified.png'),fullPage:true});await p.close();log(kind+': failed segment alone is retried; actual MP4 read-back, CRC and 433 packets pass');
 }
for(const [kind,code,retries] of [['exhausted','HTTP_503',2],['denied','HTTP_403',0],['cooldown','HTTP_429',0]]){
  const p=await open(kind);await startSave(p);await settle(p);assert.equal(await state(p),'error');const d=await report(p);assert.equal(d.errorCode,code);assert.equal(d.retryTotal,retries);assert.equal(Buffer.from(await read(p)).toString(),'keep-existing');assert.notEqual(await p.locator('#progress').getAttribute('value'),'100');if(kind==='denied')assert.equal(d.firstAttempt.errorCode,'LOCAL_NETWORK_BLOCKED');assert.equal(counts.get(kind+'/part-001.ts'),retries+1);await p.close();log(kind+': bounded/no retry and existing file preserved');
 }
 {
  const p=await open('backoff');await startSave(p);await p.waitForFunction(()=>document.getElementById('task-state').dataset.state==='retrying');await p.locator('#cancel').click();await settle(p);assert.equal(await state(p),'canceled');await new Promise(r=>setTimeout(r,1200));assert.equal(counts.get('backoff/part-001.ts'),1);assert.equal(Buffer.from(await read(p)).toString(),'keep-existing');await p.screenshot({path:path.join(out,'retry-canceled.png'),fullPage:true});await p.close();log('cancel during real retry delay stops the timer and all additional requests');
 }
 {
  const p=await open('good');await p.evaluate(()=>window.holdInspection=true);await startSave(p);await p.waitForFunction(()=>typeof window.releaseInspection==='function');assert.equal(await state(p),'verifying');assert.equal(await p.locator('#cancel').isEnabled(),true);assert.notEqual(await p.locator('#progress').getAttribute('value'),'100');assert.ok((await read(p)).length>10000);await p.screenshot({path:path.join(out,'verifying.png'),fullPage:true});await p.evaluate(()=>releaseInspection());await settle(p);assert.equal(await state(p),'complete');await p.close();log('actual file commit precedes inspection; completion waits for read-back');
 }
 for(const mode of ['corruptInspection','failInspection','cancelInspection']){
  const p=await open('good');await p.evaluate(mode=>{window[mode==='cancelInspection'?'holdInspection':mode]=true;},mode);await startSave(p);
  if(mode==='cancelInspection'){await p.waitForFunction(()=>typeof window.releaseInspection==='function');await p.locator('#cancel').click();await p.evaluate(()=>releaseInspection());}
  await settle(p);assert.equal(await state(p),'warning');assert.ok((await read(p)).length>10000);assert.equal(await p.evaluate(()=>abortCalls),0);assert.equal(await p.locator('#completed-file').isVisible(),true);assert.match(await p.locator('#status').textContent(),/파일은 저장/);
  const d=await report(p);assert.equal(d.inspectionStatus,mode==='cancelInspection'?'canceled':'failed');assert.equal(d.errorCode,mode==='cancelInspection'?'MP4_CHECK_CANCELED':'MP4_CHECK_FAILED');assert.equal(d.stage,'mp4-verify');
  await p.screenshot({path:path.join(out,mode+'.png'),fullPage:true});
  if(mode==='corruptInspection'){
   for(const width of [375,768,1280])for(const zoom of [1,1.25,1.5,2]){await p.setViewportSize({width,height:950});await p.evaluate(z=>chrome.tabs.setZoom(z),zoom);await p.waitForTimeout(40);assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),`${width}/${zoom} overflow`);}
   await p.setViewportSize({width:375,height:950});await p.screenshot({path:path.join(out,'warning-narrow-200.png'),fullPage:true});
  }
  await p.close();log(mode+': saved file remains, warning replaces success and safe diagnosis is available');
 }
 {
  const p=await open('duration');await startSave(p);await settle(p);assert.equal(await state(p),'warning',await p.locator('#status').textContent());assert.equal((await report(p)).inspectionStatus,'warning');assert.match(await p.locator('#inspection-note').textContent(),/時間|時間|시간/);await p.close();log('playlist/file duration discrepancy appears as a playback warning without deleting the saved file');
 }
 assert.deepEqual(errors,[]);await helper.waitForFunction(async()=>!(await chrome.declarativeNetRequest.getSessionRules()).length);log('new workflows produce no page errors or leaked request rules');
 await fs.writeFile(path.join(out,'results.json'),JSON.stringify({browser,version:context.browser().version(),results,counts:Object.fromEntries(counts)},null,2));
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await context?.close();server.closeAllConnections();await new Promise(r=>server.close(r));});
