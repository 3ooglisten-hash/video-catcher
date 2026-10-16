const originalSave=require('./original-save.cjs');
const {launchExtensionContext}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),{createCipheriv}=require('node:crypto'),{spawnSync}=require('node:child_process');
let context;const ts=Buffer.alloc(188*100,9);for(let i=0;i<ts.length;i+=188)ts[i]=71;
const key=Buffer.from('0123456789abcdef'),key2=Buffer.alloc(16,29);
const init=Buffer.from([0,0,0,8,102,116,121,112]),part=Buffer.from([0,0,0,8,109,111,111,102]);
function encrypt(bytes,k,seq){const cipher=createCipheriv('aes-128-cbc',k,Buffer.from(BigInt(seq).toString(16).padStart(32,'0'),'hex'));return Buffer.concat([cipher.update(bytes),cipher.final()]);}
const cases=['plain','archive','mp4','denied','short','wrong','cancel','drm','sample'];
const requests=[];let rotated=0;
const server=http.createServer((req,res)=>{
 const route=req.url.split('?')[0],same=req.headers['sec-fetch-site']==='same-origin';requests.push({route,same});res.setHeader('Cache-Control','no-store');
 if(route.endsWith('.m3u8')){
  const kind=route.slice(1,-5);let body;
  if(kind==='drm')body='#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://test",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:1,\n/a.ts';
  else if(kind==='sample')body='#EXT-X-KEY:METHOD=SAMPLE-AES,URI="/normal.key"\n#EXTINF:1,\n/a.ts';
  else if(kind==='mp4')body='#EXT-X-KEY:METHOD=AES-128,URI="/normal.key",IV=0x1\n#EXT-X-MAP:URI="/init.mp4"\n#EXT-X-KEY:METHOD=AES-128,URI="/normal.key",IV=0x2\n#EXTINF:1,\n/p.m4s';
  else if(kind==='archive')body='#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI="/rotating.key"\n#EXTINF:1,\n/a.ts\n#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=AES-128,URI="/rotating.key"\n#EXTINF:1,\n/b.ts\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:1,\n/clear.ts';
  else body='#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI="/'+kind+'.key"\n#EXTINF:1,\n/a.ts';
  res.setHeader('Content-Type','application/vnd.apple.mpegurl');res.end('#EXTM3U\n#EXT-X-TARGETDURATION:1\n'+body+'\n#EXT-X-ENDLIST\n');return;
 }
 if(route.endsWith('.key')){
  if(route==='/denied.key' || (route==='/plain.key'&&!same)){res.writeHead(403);res.end('denied');return;}
  if(route==='/cancel.key'){res.setHeader('Content-Type','application/octet-stream');res.write(key.subarray(0,8));return;}
  if(route==='/rotating.key')res.setHeader('Cache-Control','public,max-age=3600');
  res.setHeader('Content-Type','application/octet-stream');res.end(route==='/short.key'?key.subarray(0,15):route==='/wrong.key'?key2:route==='/rotating.key'?(++rotated%2?key:key2):key);return;
 }
 if(route.endsWith('.ts')||route.endsWith('.mp4')||route.endsWith('.m4s')){res.setHeader('Content-Type','image/jpeg');res.end(route==='/clear.ts'?ts:route==='/init.mp4'?encrypt(init,key,1):route==='/p.m4s'?encrypt(part,key,2):encrypt(ts,route==='/b.ts'?key2:key,route==='/b.ts'?8:7));return;}
 res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><title>AES HLS 테스트</title><h1>로컬 AES 시험</h1><script>for(const k of '+JSON.stringify(cases)+')fetch("/"+k+".m3u8").then(r=>r.text())</script>');
});
function verifyZip(buffer){
 const r=spawnSync(process.env.PYTHON_EXECUTABLE||'python',['-c',"import sys,io,zipfile\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()));assert z.testzip() is None\np=z.read('playlist.m3u8');assert b'EXT-X-KEY' not in p and b'http' not in p and b'DISCONTINUITY' in p\nassert len(z.namelist())==5\nb=bytes(71 if i%188==0 else 9 for i in range(18800))\nassert all(z.read(n)==b for n in z.namelist() if n.endswith('.ts'))"],{input:buffer});assert.equal(r.status,0,r.stderr?.toString()||r.error?.message);
}
(async()=>{
 await fs.mkdir('work',{recursive:true});await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 const downloads=await fs.mkdtemp(path.resolve('work/crypto-downloads-'));context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/crypto-profile-')),{headless:true,acceptDownloads:true,downloadsPath:downloads});context.setDefaultTimeout(15000);
 const errors=[];context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
 const worker=context.serviceWorkers()[0],ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
 const source=await context.newPage();await source.goto(origin+'/source');const helper=await context.newPage();await helper.goto(ext+'/help.html');
 const tab=await helper.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url===origin+'/source'),origin);
 await helper.waitForFunction(async id=>(await chrome.storage.session.get('tab:'+id))['tab:'+id]?.items.length>=9,tab.id);
 const cdp=await context.newCDPSession(source);await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloads,eventsEnabled:true});
 const open=async kind=>{const item=await helper.evaluate(async({id,kind})=>(await chrome.storage.session.get('tab:'+id))['tab:'+id].items.find(i=>i.url.endsWith('/'+kind+'.m3u8')),{id:tab.id,kind});assert.ok(item);const event=context.waitForEvent('page');await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:item.id});const p=await event;await p.waitForURL('**/hls.html#*');await p.waitForFunction(()=>!document.getElementById('start').disabled||document.getElementById('status').classList.contains('error'));return p;};
 const install=async p=>p.evaluate(async()=>{const root=await navigator.storage.getDirectory();window.testFile=await root.getFileHandle('crypto-existing',{create:true});const w=await testFile.createWritable();await w.write('keep-existing');await w.close();window.showSaveFilePicker=async options=>{window.pickerName=options.suggestedName;return testFile;};Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.testReport=text}});});
 const finish=async p=>{await p.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료')||document.getElementById('status').classList.contains('error'));assert.ok((await p.locator('#status').textContent()).startsWith('저장 완료'),await p.locator('#status').textContent());};
 const report=async p=>{await p.locator('#diagnostic').click();return JSON.parse(await p.evaluate(()=>testReport));};
 for(const kind of ['plain','archive','mp4']){
  const p=await open(kind);await install(p);await p.locator('#save-title').fill('AES 시험');await originalSave(p);await finish(p);
  const saved=Buffer.from(await p.evaluate(async()=>Array.from(new Uint8Array(await (await testFile.getFile()).arrayBuffer()))));if(kind==='archive')verifyZip(saved);else assert.deepEqual(saved,kind==='mp4'?Buffer.concat([init,part]):ts);
  assert.equal(await p.evaluate(()=>pickerName),'AES 시험.'+(kind==='archive'?'zip':kind==='mp4'?'mp4':'ts'));const data=await report(p);assert.equal(data.encrypted,true);assert.equal(data.encryptionMethod,'AES-128');assert.equal(data.errorCode,'');assert.ok(!JSON.stringify(data).includes('.key'));
  if(kind==='plain'){
   assert.equal(data.firstAttempt.stage,'playlist-fetch');assert.equal(data.firstAttempt.errorCode,'LOCAL_NETWORK_BLOCKED');assert.equal(data.requestMode,'original-page');assert.equal(requests.filter(x=>x.route==='/plain.key').length,1);
   await p.setViewportSize({width:740,height:900});await p.screenshot({path:'work/aes-success.png',fullPage:true});await p.evaluate(()=>document.documentElement.style.zoom=2);assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+2));await p.evaluate(()=>document.documentElement.style.zoom=1);
  }
  if(kind!=='mp4'){
   await p.evaluate(()=>{const original=chrome.downloads.download.bind(chrome.downloads);chrome.downloads.download=o=>original({...o,saveAs:false});});await p.locator('#save-method').evaluate(n=>n.open=true);await originalSave(p,true);await finish(p);const rec=await p.evaluate(async()=>(await chrome.downloads.search({orderBy:['-startTime'],limit:1}))[0]);assert.equal(rec.state,'complete');const b=await fs.readFile(rec.filename);if(kind==='archive')verifyZip(b);else assert.deepEqual(b,ts);
  }
  console.log('PASS: AES '+kind+' writes exact plaintext, correct title and safe diagnostics'+(kind!=='mp4'?' in direct and buffered modes':''));await p.close();
 }
 for(const [kind,code,stage] of [['denied','HTTP_403','key-fetch'],['short','HLS_KEY_SIZE','key-fetch'],['wrong','HLS_DECRYPT_FAILED','segment-decrypt']]){
  const p=await open(kind);await install(p);await originalSave(p);await p.waitForFunction(()=>document.getElementById('status').classList.contains('error'));assert.ok((await p.locator('#status').textContent()).includes(code));assert.equal(await p.evaluate(async()=>await (await testFile.getFile()).text()),'keep-existing');const data=await report(p);assert.equal(data.stage,stage);if(kind==='denied'){assert.equal(data.httpStatus,403);assert.equal(requests.filter(r=>r.route==='/denied.key').length,1);}await p.close();console.log('PASS: AES '+kind+' preserves existing file and reports '+code+' at '+stage);
 }
 const p=await open('cancel');await install(p);await originalSave(p);await p.waitForTimeout(250);await p.locator('#cancel').click();await p.waitForFunction(()=>document.getElementById('status').textContent.includes('CANCELED'));assert.equal(await p.evaluate(async()=>await (await testFile.getFile()).text()),'keep-existing');await p.close();console.log('PASS: cancellation while key fetch waits aborts without committing the existing file');
 for(const [kind,code,format] of [['drm','HLS_DRM_UNSUPPORTED','fairplay'],['sample','HLS_ENCRYPTION_METHOD_UNSUPPORTED','identity']]){
  const p=await open(kind);await install(p);assert.equal(await p.locator('#start').isDisabled(),true);assert.ok((await p.locator('#status').textContent()).includes(code));const data=await report(p);assert.equal(data.stage,'playlist-parse');assert.equal(data.keyFormat,format);assert.equal(data.encryptionMethod,'SAMPLE-AES');await p.close();console.log('PASS: '+kind+' remains unsupported with specific and private diagnostics');
 }
 await helper.waitForFunction(async()=>!(await chrome.declarativeNetRequest.getSessionRules()).length);assert.deepEqual(errors,[]);assert.equal(rotated,4);console.log('PASS: same-URL key rotation bypasses stale cache, tabs leave no request rules or JavaScript errors');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await context?.close();server.closeAllConnections();await new Promise(r=>server.close(r));});
