const originalSave=require('./original-save.cjs');
const {launchExtensionContext}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),{spawnSync}=require('node:child_process');
let context;const ts=Buffer.alloc(188*100,13);for(let i=0;i<ts.length;i+=188)ts[i]=71;
const init=Buffer.from([0,0,0,8,102,116,121,112]),fragment=Buffer.from([0,0,0,8,109,111,111,102]);
const requests=[],cases=['archive','mp4','failed','cancel','gap'];
const server=http.createServer((req,res)=>{
 const route=req.url.split('?')[0],same=req.headers['sec-fetch-site']==='same-origin';requests.push({route,same});res.setHeader('Cache-Control','no-store');
 if(route.endsWith('.m3u8')){const kind=route.slice(1,-5);res.setHeader('Content-Type','application/vnd.apple.mpegurl');res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n'+(kind==='mp4'?'#EXT-X-MAP:URI="/init1.mp4"\n#EXTINF:1,\n/part1.m4s\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="/init2.mp4"\n#EXTINF:1,\n/part2.m4s\n':`#EXTINF:1,\n/a.ts\n#EXT-X-DISCONTINUITY\n${kind==='gap'?'#EXT-X-GAP\n':''}#EXTINF:1,\n/${kind}.ts\n`)+'#EXT-X-ENDLIST\n');return;}
 if(route.endsWith('.ts')||route.endsWith('.mp4')||route.endsWith('.m4s')){
  if(route==='/failed.ts'||(route==='/archive.ts'&&!same)){res.writeHead(403);res.end('private error');return;}
  res.setHeader('Content-Type','application/octet-stream');
  if(route==='/cancel.ts'){res.write(ts);const timer=setInterval(()=>res.write(ts),50);res.on('close',()=>clearInterval(timer));return;}
  res.end(route.endsWith('.mp4')?init:route.endsWith('.m4s')?fragment:ts);return;
 }
 res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><title>ZIP 저장 테스트</title><h1>ZIP 저장 테스트</h1><script>for(const x of '+JSON.stringify(cases)+')fetch("/"+x+".m3u8").then(async r=>{await r.text();const files=x==="mp4"?["/init1.mp4","/init2.mp4","/part1.m4s","/part2.m4s"]:x==="gap"?[]:["/"+x+".ts"];await Promise.all(files.map(u=>fetch(u).then(r=>r.body?.cancel()).catch(()=>{})))})</script>');
});
function verify(file,kind){
 const code=`import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None\np=z.read('playlist.m3u8').decode();assert '#EXT-X-DISCONTINUITY\\n' in p;assert 'http' not in p\nn=z.namelist();assert len(n)==(6 if sys.argv[2]=='mp4' else 4)\nfor name in n:\n if name.endswith('.ts'):\n  b=z.read(name);assert len(b)==18800;assert all(v==(71 if i%188==0 else 13) for i,v in enumerate(b))\n if name.endswith('.mp4'):assert z.read(name)==bytes([0,0,0,8,102,116,121,112])\n if name.endswith('.m4s'):assert z.read(name)==bytes([0,0,0,8,109,111,111,102])\nprint('Independent ZIP CRC and media bytes verified')`;
 const r=spawnSync(process.env.PYTHON_EXECUTABLE||'python',['-c',code,file,kind],{encoding:'utf8'});assert.equal(r.status,0,r.stderr||r.error?.message);
}
(async()=>{
 await fs.mkdir('work',{recursive:true});await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 const downloads=await fs.mkdtemp(path.resolve('work/archive-downloads-'));context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/archive-profile-')),{headless:true,acceptDownloads:true,downloadsPath:downloads});context.setDefaultTimeout(15000);
 const errors=[];context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
 const worker=context.serviceWorkers()[0],ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
 const source=await context.newPage();await source.goto(origin+'/source');const helper=await context.newPage();await helper.goto(ext+'/help.html');
 const tab=await helper.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url===origin+'/source'),origin);
 await helper.waitForFunction(async id=>(await chrome.storage.session.get('tab:'+id))['tab:'+id]?.items.length>=5,tab.id);
 const cdp=await context.newCDPSession(source);await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloads,eventsEnabled:true});
 const open=async kind=>{const item=await helper.evaluate(async({id,kind})=>(await chrome.storage.session.get('tab:'+id))['tab:'+id].items.find(i=>i.url.endsWith('/'+kind+'.m3u8')),{id:tab.id,kind});const event=context.waitForEvent('page');await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:item.id});const p=await event;await p.waitForURL('**/hls.html#*');await p.waitForFunction(()=>!document.getElementById('start').disabled||document.getElementById('status').classList.contains('error'));return p;};
 const install=async p=>p.evaluate(async()=>{const root=await navigator.storage.getDirectory();window.testFile=await root.getFileHandle('archive-existing.zip',{create:true});const w=await testFile.createWritable();await w.write('keep-existing');await w.close();window.showSaveFilePicker=async options=>{window.pickerName=options.suggestedName;return testFile;};Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.testReport=text}});});
 const finish=async p=>{await p.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료')||document.getElementById('status').classList.contains('error'));assert.ok((await p.locator('#status').textContent()).startsWith('저장 완료'),await p.locator('#status').textContent());};
 for(const kind of ['archive','mp4']){
  const p=await open(kind);assert.equal(await p.locator('#original-label').textContent(),'원본 HLS ZIP 저장');await p.locator('#save-title').fill('직접 정한 제목.mp4.zip');await install(p);await originalSave(p);await finish(p);assert.equal(await p.evaluate(()=>pickerName),'직접 정한 제목.zip');
  const file=path.resolve('work/archive-'+kind+'.zip');await fs.writeFile(file,Buffer.from(await p.evaluate(async()=>Array.from(new Uint8Array(await (await testFile.getFile()).arrayBuffer())))));verify(file,kind);
  await p.locator('#diagnostic').click();const report=JSON.parse(await p.evaluate(()=>testReport));assert.equal(report.saveMode,'hls-archive-to-file');assert.equal(report.discontinuityCount,1);assert.equal(report.archiveRequired,true);assert.equal(report.errorCode,'');
  if(kind==='archive'){
   assert.equal(report.firstAttempt.errorCode,'LOCAL_NETWORK_BLOCKED');assert.equal(report.requestMode,'original-page');assert.equal(requests.filter(r=>r.route==='/archive.ts').length,2);
   await p.setViewportSize({width:740,height:900});await p.screenshot({path:'work/archive-success.png',fullPage:true});await p.evaluate(()=>document.documentElement.style.zoom=2);assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+2));await p.evaluate(()=>document.documentElement.style.zoom=1);
   await p.evaluate(()=>{const original=chrome.downloads.download.bind(chrome.downloads);chrome.downloads.download=o=>{window.downloadName=o.filename;return original({...o,saveAs:false});};});await p.locator('#save-method').evaluate(n=>n.open=true);await originalSave(p,true);await finish(p);const record=await p.evaluate(async()=>(await chrome.downloads.search({orderBy:['-startTime'],limit:1}))[0]);assert.equal(record.state,'complete');assert.equal(await p.evaluate(()=>downloadName),'직접 정한 제목.zip');verify(record.filename,'archive');console.log('PASS: buffered ZIP completes via browser download with edited title and independent CRC verification');
  }
  await p.close();console.log('PASS: '+kind+' ZIP direct save preserves discontinuity, exact media/init bytes and diagnostic mode');
 }
 const failed=await open('failed');await install(failed);await originalSave(failed);await failed.waitForFunction(()=>document.getElementById('status').classList.contains('error'));assert.match(await failed.locator('#status').textContent(),/HTTP_403/);assert.equal(await failed.evaluate(async()=>await (await testFile.getFile()).text()),'keep-existing');await failed.close();console.log('PASS: second-period refusal never commits a partial ZIP over an existing file');
 const cancel=await open('cancel');await install(cancel);await originalSave(cancel);await cancel.waitForFunction(()=>document.getElementById('progress').value>0);await cancel.locator('#cancel').click();await cancel.waitForFunction(()=>document.getElementById('status').textContent.includes('CANCELED'));assert.equal(await cancel.evaluate(async()=>await (await testFile.getFile()).text()),'keep-existing');await cancel.close();console.log('PASS: cancel aborts ZIP transaction and preserves existing bytes');
 const gap=await open('gap');assert.equal(await gap.locator('#start').isDisabled(),true);assert.match(await gap.locator('#status').textContent(),/HLS_GAP_UNSUPPORTED/);assert.equal(requests.some(r=>r.route==='/gap.ts'),false);await gap.close();console.log('PASS: missing segment has a distinct error before downloading media');
 await helper.waitForFunction(async()=>!(await chrome.declarativeNetRequest.getSessionRules()).length);assert.deepEqual(errors,[]);console.log('PASS: ZIP save tabs leave no request rules or JavaScript errors');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await context?.close();await new Promise(r=>server.close(r));});
