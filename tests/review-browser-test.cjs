const originalSave=require('./original-save.cjs');
const {launchExtensionContext,executablePath}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
let context;const log=[],metrics={};const ts=Buffer.alloc(188*2000,9);for(let i=0;i<ts.length;i+=188)ts[i]=71;
const init=Buffer.from([0,0,0,8,102,116,121,112]),part=Buffer.from([0,0,0,8,109,111,111,102]);
const server=http.createServer((req,res)=>{
 const route=req.url.split('?')[0],same=req.headers['sec-fetch-site']==='same-origin';log.push({route,same});res.setHeader('Cache-Control','no-store');
 if(route.endsWith('.m3u8')){res.setHeader('Content-Type','application/vnd.apple.mpegurl');const kind=route.slice(1,-5);res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n'+(kind==='mp4'?'#EXT-X-MAP:URI="/init.mp4"\n#EXTINF:1,\n/part.mp4\n':'#EXTINF:1,\n/public.ts\n#EXTINF:1,\n/'+kind+'.ts\n')+'#EXT-X-ENDLIST\n');return;}
 if(route.endsWith('.ts')||route==='/init.mp4'||route==='/part.mp4'){
  if(route!=='/public.ts' && !same){res.writeHead(route==='/html.ts'?200:403,{'Content-Type':'application/octet-stream'});res.write('<ht');setTimeout(()=>res.end('ml>private-secret</html>'),50);return;}
  res.setHeader('Content-Type','application/octet-stream');res.end(route==='/init.mp4'?init:route==='/part.mp4'?part:ts);return;
 }
 if(route==='/clip.webm'){res.setHeader('Content-Type','video/webm');res.end(Buffer.from([26,69,223,163,1,2,3]));return;}
 res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><title>검토용 페이지</title><h1>검토용 영상</h1><video src="/clip.webm"></video><script>for(const x of ["deny","html","mp4"])fetch("/"+x+".m3u8").then(r=>r.text())</script>');
});
(async()=>{
 await fs.mkdir('work',{recursive:true});await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port,extension=path.resolve(process.env.EXTENSION_DIR || 'extension');
 context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/review-profile-')),{executablePath,headless:true,viewport:{width:1000,height:800},args:[]});context.setDefaultTimeout(15000);
 let worker=context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');const ext=worker.url().slice(0,worker.url().lastIndexOf('/'));metrics.browser=context.browser().version();metrics.node=process.version;
 const source=await context.newPage();await source.goto(origin+'/source');const helper=await context.newPage();await helper.goto(ext+'/help.html');const tab=await helper.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url===origin+'/source'),origin);
 await helper.waitForFunction(async id=>(await chrome.storage.session.get('tab:'+id))['tab:'+id]?.items.length>=4,tab.id);
 await worker.evaluate(()=>{globalThis.ipcCounts={};const original=chrome.scripting.executeScript.bind(chrome.scripting);chrome.scripting.executeScript=options=>{if(options.func?.name==='pageTransfer'){const a=options.args[0];globalThis.ipcCounts[a]=(globalThis.ipcCounts[a]||0)+1;}return original(options);};});
 const open=async suffix=>{const item=await helper.evaluate(async({id,suffix})=>(await chrome.storage.session.get('tab:'+id))['tab:'+id].items.find(i=>i.url.endsWith(suffix)),{id:tab.id,suffix});const event=context.waitForEvent('page');const reply=await helper.evaluate(({tabId,item})=>chrome.runtime.sendMessage({type:item.kind==='hls'?'OPEN_HLS':'DOWNLOAD',tabId,id:item.id}),{tabId:tab.id,item});assert.equal(reply.ok,true);const p=await event;await p.waitForURL('**/*.html#*');await p.waitForFunction(()=>!document.getElementById('start').disabled || document.getElementById('status').classList.contains('error'));assert.equal(await p.locator('#start').isDisabled(),false,await p.locator('#status').textContent());return p;};
 const installFile=async p=>p.evaluate(async()=>{const root=await navigator.storage.getDirectory();window.testFile=await root.getFileHandle('review.bin',{create:true});const w=await testFile.createWritable();await w.write('existing');await w.close();window.showSaveFilePicker=async()=>testFile;});
 for(const name of ['deny','html','mp4']){
  const p=await open('/'+name+'.m3u8');await installFile(p);await p.locator('#save-title').fill('직접 바꾼 제목');await originalSave(p);await p.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료') || document.getElementById('status').classList.contains('error'));
  assert.ok((await p.locator('#status').textContent()).startsWith('저장 완료'),await p.locator('#status').textContent());const b=Buffer.from(await p.evaluate(async()=>Array.from(new Uint8Array(await (await testFile.getFile()).arrayBuffer()))));assert.ok(b.equals(name==='mp4'?Buffer.concat([init,part]):Buffer.concat([ts,ts])));
  await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw new Error('blocked');}}}));await p.locator('#diagnostic').click();assert.equal(await p.locator('#diagnostic-detail').isVisible(),true);const report=JSON.parse(await p.locator('#diagnostic-text').textContent());assert.equal(report.requestMode,'original-page');assert.equal(report.firstAttempt.stage,'playlist-fetch');assert.equal(report.firstAttempt.errorCode,'LOCAL_NETWORK_BLOCKED');assert.equal(await p.locator('#save-title').inputValue(),'직접 바꾼 제목');
  if(name==='html'){
   await p.screenshot({path:path.resolve('work/review-hls.png'),fullPage:true});metrics.layouts=[];
   for(const zoom of [1.25,1.5,2]){await p.setViewportSize({width:740,height:800});await p.evaluate(z=>document.documentElement.style.zoom=z,zoom);const box=await p.evaluate(()=>({width:document.documentElement.scrollWidth,viewport:document.documentElement.clientWidth}));assert.ok(box.width<=box.viewport+2);metrics.layouts.push({name:'hls',zoom,...box});await p.screenshot({path:path.resolve('work/review-hls-'+zoom+'.png'),fullPage:true});}
  }await p.close();console.log('PASS: real HLS '+name+' per-piece fallback, exact bytes, title and manual diagnostics');
 }
 metrics.ipc=await worker.evaluate(()=>globalThis.ipcCounts);
 // CSS zoom is measured separately from operating-system or browser chrome zoom.
 const file=await open('/clip.webm');await installFile(file);await file.locator('#save-title').fill('유지할 한글 제목 😀');
 await file.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw new Error('blocked');}}}));await file.locator('#diagnostic').click();assert.equal(await file.locator('#diagnostic-detail').isVisible(),true);
 const popup=await context.newPage();await popup.addInitScript(tab=>{const query=chrome.tabs.query.bind(chrome.tabs);chrome.tabs.query=d=>d.active?Promise.resolve([tab]):query(d);},tab);await popup.goto(ext+'/popup.html');await popup.waitForSelector('.media-card');
 const first=popup.locator('.media-card button').first();await first.focus();const handle=await first.elementHandle();
 for(let i=0;i<3;i++)await helper.evaluate(async id=>{const key='tab:'+id,state=(await chrome.storage.session.get(key))[key];state.items.forEach(i=>i.lastSeen=Date.now());await chrome.storage.session.set({[key]:state});},tab.id);
 await popup.waitForTimeout(1500);assert.equal(await handle.evaluate(n=>n===document.activeElement),true);console.log('PASS: popup polling preserves focused button identity');
 metrics.layouts ||= [];
 for(const [name,p] of [['popup',popup],['file',file],['help',helper]])for(const zoom of [1.25,1.5,2]){
  await p.setViewportSize({width:name==='popup'?410:740,height:800});await p.evaluate(z=>document.documentElement.style.zoom=z,zoom);
  const box=await p.evaluate(()=>({width:document.documentElement.scrollWidth,viewport:document.documentElement.clientWidth,font:parseFloat(getComputedStyle(document.querySelector('.small-note') || document.querySelector('p')).fontSize)}));assert.ok(box.width<=box.viewport+2,JSON.stringify({name,zoom,...box}));metrics.layouts.push({name,zoom,...box});
  await p.screenshot({path:path.resolve('work/review-'+name+'-'+zoom+'.png'),fullPage:true});
 }
 await file.setViewportSize({width:320,height:700});await file.evaluate(()=>document.documentElement.style.zoom=1);assert.ok(await file.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));await file.locator('#save-title').focus();await file.keyboard.press('Tab');assert.equal(await file.evaluate(()=>document.activeElement.id),'start');console.log('PASS: CSS zoom 125/150/200, narrow file layout and keyboard tab order');
 // Measure the existing full-tree scanner and coalescing without speculative rewrites.
 await source.evaluate(()=>{const root=document.createElement('section');for(let i=0;i<5000;i++)root.append(document.createElement('span'));document.body.append(root);});
 const measured=await helper.evaluate(async tabId=>{const [r]=await chrome.scripting.executeScript({target:{tabId},func:()=>{const times=[];for(let i=0;i<10;i++){const t=performance.now();globalThis.__videoCatcherInspectMedia();times.push(performance.now()-t);}return {nodes:document.querySelectorAll('*').length,scanMilliseconds:times};}});return r.result;},tab.id);metrics.scan=measured;
 await helper.evaluate(()=>{globalThis.storageChanges=0;chrome.storage.onChanged.addListener((c,area)=>{if(area==='session' && Object.keys(c).some(k=>k.startsWith('tab:')))globalThis.storageChanges++;});});
 await source.evaluate(()=>{for(let i=0;i<100;i++){const n=document.createElement('i');document.body.append(n);n.remove();}});await helper.waitForTimeout(1000);metrics.storageWritesFor100IrrelevantMutations=await helper.evaluate(()=>globalThis.storageChanges);console.log('PASS: measured scanner and mutation/storage traffic');
 // Restart a real worker, preserving a live job while deleting unrelated state.
 await popup.close();const jobId=file.url().split('#')[1];
 const ownerBefore=await helper.evaluate(async id=>(await chrome.storage.session.get('job:'+id))['job:'+id],jobId);assert.equal(ownerBefore.requestContext?.observed,true,JSON.stringify(ownerBefore));assert.ok(ownerBefore.ruleIds?.length);

 await helper.evaluate(async()=>{await chrome.storage.session.set({'job:expired-fixture':{kind:'file',url:'https://fixture.invalid/video',created:1},'job-tab:987654321':'expired-fixture'});await chrome.declarativeNetRequest.updateSessionRules({addRules:[{id:999999,priority:1,action:{type:'block'},condition:{urlFilter:'https://orphan.invalid/',resourceTypes:['xmlhttprequest']}}]});});
 const cdp=await context.newCDPSession(helper);await cdp.send('ServiceWorker.enable');
 const restart=async()=>{const current=context.serviceWorkers().find(w=>w.url()===ext+'/background.js');await current.evaluate(()=>globalThis.restartProbe='old');await require('./stop-worker.cjs')(cdp,ext+'/background.js');const r=await helper.evaluate(id=>chrome.runtime.sendMessage({type:'LIST',tabId:id}),tab.id);assert.equal(r.ok,true);assert.equal(await current.evaluate(()=>globalThis.restartProbe),undefined,'worker global must actually reset');};await restart();
 let state=await helper.evaluate(()=>chrome.storage.session.get(null)),rules=await helper.evaluate(()=>chrome.declarativeNetRequest.getSessionRules());assert.ok(state['job:'+jobId]);assert.equal(state['job:expired-fixture'],undefined);assert.equal(state['job-tab:987654321'],undefined);assert.equal(rules.some(r=>r.id===999999),false);assert.ok(rules.length>0,JSON.stringify({state,rules,ownerBefore}));
 await helper.evaluate(()=>chrome.declarativeNetRequest.getSessionRules().then(r=>chrome.declarativeNetRequest.updateSessionRules({removeRuleIds:r.map(r=>r.id)})));await restart();rules=await helper.evaluate(()=>chrome.declarativeNetRequest.getSessionRules());assert.ok(rules.length>0);assert.equal(await file.locator('#save-title').inputValue(),'유지할 한글 제목 😀');console.log('PASS: actual worker restart preserves live job/title, repairs missing rules, removes orphan job/rule');
 await file.locator('#start').click();await file.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료'));console.log('PASS: live save still works after worker restart');
 // Duplicate save tabs cannot take over an existing job.
 const clone=await context.newPage();await clone.goto(file.url());await clone.waitForFunction(()=>document.getElementById('status').classList.contains('error'));assert.equal(await clone.locator('#start').isDisabled(),true);await clone.close();
 const beforeReload=await file.evaluate(async id=>(await chrome.storage.session.get('job:'+id))['job:'+id].saveDocumentId,jobId);
 await file.reload();await file.waitForFunction(()=>!document.getElementById('start').disabled);const afterReload=await file.evaluate(async id=>(await chrome.storage.session.get('job:'+id))['job:'+id].saveDocumentId,jobId);assert.notEqual(afterReload,beforeReload);
 const requestSource=()=>file.evaluate(({jobId,url})=>chrome.runtime.sendMessage({type:'PAGE_TRANSFER',jobId,transferId:crypto.randomUUID(),action:'begin',url}),{jobId,url:origin+'/clip.webm'});
 await source.evaluate(()=>location.hash='different-video');assert.equal((await requestSource()).result.code,'SOURCE_CHANGED');await source.evaluate(()=>history.replaceState(null,'','/source'));await source.reload();assert.equal((await requestSource()).result.code,'SOURCE_CHANGED');
 console.log('PASS: duplicate save tab rejected, reload rebinds save document, hash/same-URL source navigation rejected');
 await file.goto(ext+'/help.html');await helper.waitForFunction(async id=>!(await chrome.storage.session.get('job:'+id))['job:'+id],jobId);assert.equal((await helper.evaluate(()=>chrome.declarativeNetRequest.getSessionRules())).length,0);console.log('PASS: navigating save tab away removes its job and rules');
 await fs.writeFile('work/review-metrics.json',JSON.stringify(metrics,null,2));console.log('METRICS '+JSON.stringify(metrics));
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await context?.close();await new Promise(r=>server.close(r));});
