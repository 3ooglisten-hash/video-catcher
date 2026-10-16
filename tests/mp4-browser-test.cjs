const {launchExtensionContext}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),{createCipheriv}=require('node:crypto');
const startSave=require('./start-save.cjs');
const root=path.resolve('tests/fixtures/mp4'),cases=['ts','fmp4','bframes','hevc','silent','ts-reset','fmp4-reset','aes','page','denied','changed','delayed'];
const keys=[Buffer.alloc(16,31),Buffer.alloc(16,72)];let context,pending=0,aborted=0;
const logs=[],errors=[],results=[];
const server=http.createServer(async(req,res)=>{
 try{
  const [kind,name]=new URL(req.url,'http://fixture').pathname.slice(1).split('/');
  const referer=req.headers.referer||'',same=req.headers['sec-fetch-site']==='same-origin'||referer===`https://${req.headers.host}/`;logs.push({kind,name,same,fetchSite:req.headers['sec-fetch-site']||'',referer,cookie:!!req.headers.cookie});res.setHeader('Cache-Control','no-store');
  if(new URL(req.url,'http://fixture').pathname==='/source')res.setHeader('Set-Cookie','fixture_auth=controlled; Secure; SameSite=Lax; Path=/');
  if(cases.includes(kind)){
   if(name==='list.m3u8'){
    let text=await fs.readFile(path.join(root,['aes','page','denied','changed','delayed'].includes(kind)?'ts':kind,'list.m3u8'),'utf8');
    if(kind==='aes')text=text.replace('#EXTINF:','#EXT-X-KEY:METHOD=AES-128,URI="key0"\n#EXTINF:').replace('#EXTINF:2.000000,\npart-001','#EXT-X-KEY:METHOD=AES-128,URI="key1"\n#EXT-X-DISCONTINUITY\n#EXTINF:2.000000,\npart-001');
    res.setHeader('Content-Type','application/vnd.apple.mpegurl');res.end(text);return;
   }
   if(name?.startsWith('key')){res.end(keys[Number(name.slice(3))]);return;}
   if((kind==='denied'&&name==='part-001.ts')||(kind==='page'&&name?.startsWith('part-')&&!same)){res.writeHead(403);res.end('PRIVATE denied');return;}
   const folder=kind==='changed'?(name==='part-001.ts'?'changed':'ts'):['aes','page','denied','delayed'].includes(kind)?'ts':kind;
   let bytes=await fs.readFile(path.join(root,folder,name));
   if(kind==='aes'){
    const i=Number(name.match(/\d+/)[0]),iv=Buffer.alloc(16);iv.writeUInt32BE(i,12);
    const cipher=createCipheriv('aes-128-cbc',keys[Math.min(i,1)],iv);bytes=Buffer.concat([cipher.update(bytes),cipher.final()]);
   }
   res.setHeader('Content-Type','application/octet-stream');
   if(kind==='delayed'&&name==='part-001.ts'){pending++;res.write(bytes.subarray(0,188));res.on('close',()=>{pending--;aborted++;});return;}
   res.end(bytes);return;
  }
  res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><title>합성 영상 MP4 저장 시험</title><p>Local synthetic fixtures only</p><script>for(const k of '+JSON.stringify(cases)+')fetch("/"+k+"/list.m3u8").then(r=>r.text())</script>');
 }catch(e){res.writeHead(500);res.end('fixture failure');}
});
const log=name=>{results.push(name);console.log('PASS: '+name);};
(async()=>{
 await fs.mkdir('work',{recursive:true});await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;process.env.TEST_HTTP_FIXTURE_PORT=String(port);const origin='https://fixture.example.com:'+port;
 const downloads=await fs.mkdtemp(path.resolve('work/mp4-downloads-'));
 context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/mp4-profile-')),{headless:true,acceptDownloads:true,downloadsPath:downloads});context.setDefaultTimeout(20000);
 context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
 const version=context.browser().version(),browser=/msedge/i.test(process.env.BROWSER_EXECUTABLE||'')?'edge':'chrome',out=path.resolve('work/mp4-output/'+browser);await fs.mkdir(out,{recursive:true});
 const worker=context.serviceWorkers()[0],ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
 const source=await context.newPage();await source.goto(origin+'/source');const helper=await context.newPage();await helper.goto(ext+'/help.html');
 const tab=await helper.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url===origin+'/source'),origin);assert.ok(tab?.id);
 const frame=await helper.evaluate(async id=>{const [result]=await chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},func:()=>location.href});return {documentId:result.documentId,documentURL:result.result};},tab.id);
 const items=await helper.evaluate(({tabId,frame,origin,kinds})=>kinds.map(kind=>({id:crypto.randomUUID(),kind:'hls',url:`${origin}/${kind}/list.m3u8`,mime:'application/vnd.apple.mpegurl',source:'resource',lastSeen:Date.now(),sourceDocument:{tabId,frameId:0,documentId:frame.documentId,documentURL:frame.documentURL}})),{tabId:tab.id,frame,origin,kinds:cases});
 await helper.evaluate(({id,items})=>chrome.storage.session.set({['tab:'+id]:{items,frames:{'0':{title:{value:'synthetic fixture',rank:70}}},updated:Date.now()}}),{id:tab.id,items});
 const cdp=await context.newCDPSession(source);await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloads,eventsEnabled:true});
 async function open(kind){
  const item=await helper.evaluate(async({id,kind})=>{const items=(await chrome.storage.session.get('tab:'+id))['tab:'+id]?.items||[];return {item:items.find(i=>new URL(i.url).pathname==='/'+kind+'/list.m3u8'),urls:items.map(i=>new URL(i.url).pathname)};},{id:tab.id,kind});assert.ok(item.item,'missing fixture candidate: '+JSON.stringify(item.urls));
  const event=context.waitForEvent('page');await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:item.item.id});const p=await event;await p.waitForURL('**/hls.html#*');await p.locator('#privacy-gate').waitFor({state:'visible'});await p.locator('#privacy-ack').check();await p.locator('#privacy-continue').click();
  await p.waitForFunction(()=>!document.getElementById('start').disabled||document.getElementById('status').classList.contains('error'));assert.equal(await p.locator('#start').isDisabled(),false,await p.locator('#status').textContent());
  await p.evaluate(async()=>{
   // A codec API call is a failure: packet copying must not decode or encode.
   window.codecCalls=[];
   for(const n of ['VideoEncoder','AudioEncoder','VideoDecoder','AudioDecoder'])window[n]=class {constructor(){codecCalls.push(n);throw Error('Codec API forbidden');}static isConfigSupported(){codecCalls.push(n);throw Error('Codec API forbidden');}};
   window.cspErrors=[];addEventListener('securitypolicyviolation',e=>cspErrors.push(e.violatedDirective));
   const root=await navigator.storage.getDirectory();window.testFile=await root.getFileHandle('existing.mp4',{create:true});let w=await testFile.createWritable();await w.write('keep-existing');await w.close();
   window.showSaveFilePicker=async options=>{window.pickerName=options.suggestedName;return {name:options.suggestedName,getFile:()=>testFile.getFile(),async createWritable(){
    const native=await testFile.createWritable();return {write:chunk=>native.write(chunk),abort:()=>native.abort(),async close(){if(window.holdCommit)await new Promise(r=>window.releaseCommit=r);await native.close();}};
   }};};
   Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.testReport=text}});
  });return p;
 }
 async function done(p){await p.waitForFunction(()=>['complete','error','canceled'].includes(document.getElementById('task-state').dataset.state));if(await p.locator('#task-state').getAttribute('data-state')!=='complete')console.log('FAILED REQUESTS '+JSON.stringify(logs.filter(item=>item.kind==='page'&&item.name?.startsWith('part'))));assert.equal(await p.locator('#task-state').getAttribute('data-state'),'complete',await p.locator('#status').textContent());}
 async function read(p){return Buffer.from(await p.evaluate(async()=>Array.from(new Uint8Array(await (await testFile.getFile()).arrayBuffer()))));}
 async function report(p){await p.locator('#diagnostic').click();return JSON.parse(await p.evaluate(()=>testReport));}
 for(const kind of ['ts','fmp4','bframes','hevc','silent','ts-reset','fmp4-reset','aes','page']){
  const p=await open(kind);assert.match(await p.locator('#start').textContent(),/MP4 저장/);assert.match(await p.locator('#result-title').textContent(),/MP4/);assert.match(await p.locator('#summary').textContent(),/오디오 미확인/);
  await p.locator('#save-title').fill('한 파일로 저장하는 합성 영상');
  if(kind==='ts'){
   await p.setViewportSize({width:880,height:1000});await p.screenshot({path:path.join(out,'mp4-ready.png'),fullPage:true});
   await p.evaluate(()=>window.holdCommit=true);
  }
  await startSave(p);
  if(kind==='page'){await p.locator('#page-retry').waitFor({state:'visible'});await p.locator('#page-retry').click();}
  if(kind==='ts'){
   await p.waitForFunction(()=>typeof window.releaseCommit==='function');assert.equal(await p.locator('#cancel').isDisabled(),true);assert.notEqual(await p.locator('#progress').getAttribute('value'),'100');assert.equal(await p.locator('#task-state').getAttribute('data-state'),'committing');assert.equal((await read(p)).toString(),'keep-existing');
   await p.screenshot({path:path.join(out,'mp4-committing.png'),fullPage:true});await p.evaluate(()=>releaseCommit());
   log('native MP4 transaction commits only after finalization; cancellation disabled and progress below 100 until close resolves');
  }
  if(kind==='page'&&await p.locator('#task-state').getAttribute('data-state')==='error')console.log('PAGE FIXTURE REQUESTS '+JSON.stringify(logs.filter(item=>item.kind==='page'&&item.name?.startsWith('part'))));
  await done(p);assert.equal(await p.evaluate(()=>pickerName),'한 파일로 저장하는 합성 영상.mp4');assert.equal(await p.locator('#progress').getAttribute('value'),'100');
  assert.match(await p.locator('#completed-name').textContent(),/\.mp4$/);assert.match(await p.locator('#completed-method').textContent(),/직접 저장/);
  assert.match(await p.locator('#summary').textContent(),kind==='silent'?/음성 트랙 없음/:/음성 1개 포함/);
  const bytes=await read(p);assert.ok(bytes.includes(Buffer.from('ftyp')));await fs.writeFile(path.join(out,kind+'.mp4'),bytes);
  const d=await report(p);assert.equal(d.saveMode,'hls-mp4-to-file');assert.equal(d.remuxMode,'copy');assert.equal(d.videoTracks,1);assert.equal(d.audioTracks,kind==='silent'?0:1);assert.equal(d.errorCode,'');assert.ok(!JSON.stringify(d).includes('PRIVATE'));
  if(kind==='page'){assert.equal(d.requestMode,'original-page');assert.equal(d.firstAttempt.errorCode,'HTTP_403');const attempts=logs.filter(item=>item.kind==='page'&&item.name==='part-000.ts');assert.equal(attempts.length,2);assert.equal(attempts[0].cookie,false);assert.equal(attempts[1].same,true);assert.equal(attempts[1].cookie,true,'explicit same-origin page retry may send its controlled session cookie');}
  assert.deepEqual(await p.evaluate(()=>codecCalls),[]);assert.deepEqual(await p.evaluate(()=>cspErrors),[]);
  if(kind==='ts'){
   await p.screenshot({path:path.join(out,'mp4-complete.png'),fullPage:true});
   await p.evaluate(()=>{window.holdCommit=false;const native=chrome.downloads.download.bind(chrome.downloads);chrome.downloads.download=o=>native({...o,saveAs:false});});
   await p.locator('#save-method').evaluate(n=>n.open=true);await p.locator('#fallback').click();await done(p);
   const rec=await p.evaluate(async()=>(await chrome.downloads.search({orderBy:['-startTime'],limit:1}))[0]);assert.equal(rec.state,'complete');assert.match(rec.filename,/\.mp4$/);assert.equal((await report(p)).saveMode,'hls-mp4-buffer');await fs.copyFile(rec.filename,path.join(out,'fallback.mp4'));
   log('MP4 buffer fallback completes a real browser download and retains edited filename');
   await p.evaluate(()=>{chrome.downloads.download=()=>new Promise((resolve,reject)=>{window.rejectPendingDownload=()=>reject(new DOMException('취소','AbortError'));});});
   await p.locator('#fallback').click();await p.waitForFunction(()=>typeof window.rejectPendingDownload==='function');
   assert.equal(await p.locator('#cancel').isEnabled(),true);assert.notEqual(await p.locator('#progress').getAttribute('value'),'100');
   await p.locator('#cancel').click();await p.evaluate(()=>rejectPendingDownload());await p.waitForFunction(()=>document.getElementById('task-state').dataset.state==='canceled');
   log('buffer MP4 remains cancelable while waiting for browser download acceptance');
  }
  await p.close();log(kind+' HLS saves one native MP4 with all expected tracks and zero codec API calls');
 }
 for(const [kind,code] of [['changed','HLS_MP4_CONFIG_CHANGED'],['denied','HTTP_403']]){
  const p=await open(kind);await startSave(p);await p.waitForFunction(()=>document.getElementById('task-state').dataset.state==='error');assert.match(await p.locator('#status').textContent(),new RegExp(code));assert.equal((await read(p)).toString(),'keep-existing');assert.equal((await report(p)).segmentIndex,2);
  if(kind==='changed'){
   assert.equal(await p.locator('#save-method').evaluate(n=>n.open),true);assert.equal(await p.locator('#original').isVisible(),true);
   await p.setViewportSize({width:375,height:900});await p.evaluate(()=>chrome.tabs.setZoom(2));await p.waitForTimeout(180);assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
   await p.screenshot({path:path.join(out,'mp4-error-narrow.png'),fullPage:true});
  }
  await p.close();log(kind+' late failure preserves existing file and reports the failing segment');
 }
 const p=await open('delayed'),before=aborted;await startSave(p);for(let n=0;!pending&&n<200;n++)await new Promise(r=>setTimeout(r,20));assert.ok(pending);await p.locator('#cancel').click();await p.waitForFunction(()=>document.getElementById('task-state').dataset.state==='canceled');assert.equal((await read(p)).toString(),'keep-existing');for(let n=0;aborted===before&&n<100;n++)await new Promise(r=>setTimeout(r,20));assert.ok(aborted>before);await p.close();log('cancel aborts pending segment request, preserves existing native file and never reports completion');
 await helper.waitForFunction(async()=>!(await chrome.declarativeNetRequest.getSessionRules()).length);assert.deepEqual(errors,[]);log('new native extension tabs have no JavaScript errors or leaked request rules');
 await fs.writeFile(path.join(out,'results.json'),JSON.stringify({browser,version,results,requests:logs.length},null,2));
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await context?.close();server.closeAllConnections();await new Promise(r=>server.close(r));delete process.env.TEST_HTTP_FIXTURE_PORT;});
