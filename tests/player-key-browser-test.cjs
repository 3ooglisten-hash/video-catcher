const originalSave=require('./original-save.cjs');
const {launchExtensionContext}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),{createCipheriv}=require('node:crypto'),{spawnSync}=require('node:child_process');
const makeTs=require('./hls-fixture.cjs');
const key=Buffer.from('0123456789abcdef');let context,ts,encrypted,vendor;
const requests=[];const rotating=process.env.ROTATING_KEY==='1';let playlistReads=0;
const keyPath=rotating?'/v/session':'/session';
const isKey=url=>url.split('?')[0]===keyPath;
const envelope={bytecode_cipher:'synthetic',bytecode_nonce:'synthetic',session_seed:'synthetic',encrypted_key:'synthetic',key_length:16,version:5,fixture_key:key.toString('base64')};
const playlist='#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI="/session",IV=0x00000000000000000000000000000001\n#EXTINF:2,\n/a.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2,\n/a.ts\n#EXT-X-ENDLIST\n';
const server=http.createServer((req,res)=>{
 requests.push({url:req.url,same:req.headers['sec-fetch-site']==='same-origin',referer:req.headers.referer||''});res.setHeader('Cache-Control','no-store');
 if(req.url==='/hls.js'){res.setHeader('Content-Type','text/javascript');res.end(vendor);return;}
 if(req.url==='/watch'){res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><meta charset="utf-8"><title>원본 HLS 키 시험</title><iframe src="/player" width="360" height="240"></iframe>');return;}
 if(req.url==='/player'){res.setHeader('Content-Type','text/html; charset=utf-8');res.end(`<!doctype html><meta charset="utf-8"><title>로컬 키 플레이어</title><video controls muted loop width="320"></video><script src="/hls.js"></script><script>
 class FixtureLoader extends Hls.DefaultConfig.loader {load(context,config,callbacks){if(!new URL(context.url).pathname.endsWith('/session'))return super.load(context,config,callbacks);super.load(context,config,{...callbacks,onSuccess:(response,...rest)=>{const json=JSON.parse(new TextDecoder().decode(response.data));response.data=Uint8Array.from(atob(json.fixture_key),c=>c.charCodeAt(0)).buffer;callbacks.onSuccess(response,...rest);}});}}
 const video=document.querySelector('video'),hls=new Hls({loader:FixtureLoader});video._l5={hls};hls.loadSource(location.origin+'/list.m3u8');hls.attachMedia(video);hls.on(Hls.Events.MANIFEST_PARSED,()=>video.play().catch(()=>{}));window.playerHls=hls;window.fixtureErrors=[];hls.on(Hls.Events.ERROR,(_,e)=>fixtureErrors.push({details:e.details,fatal:e.fatal,reason:e.reason,error:e.error?.stack}));
 </script>`);return;}
 if(req.url==='/list.m3u8'){res.setHeader('Content-Type','application/vnd.apple.mpegurl');const token=++playlistReads;res.end(rotating?playlist.replace('/session',keyPath+'?v=fixture&p=video&t='+token+'&e='+token):playlist);return;}
 if(isKey(req.url)){res.setHeader('Content-Type','application/json');res.end(JSON.stringify(envelope));return;}
 if(req.url==='/a.ts'){res.setHeader('Content-Type','application/octet-stream');res.end(encrypted);return;}
 res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>fixture generator</title>');
});
function verifyZip(buffer){const script="import sys,io,zipfile,base64\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()));assert z.testzip() is None\np=z.read('playlist.m3u8');assert b'EXT-X-KEY' not in p and b'http' not in p and b'DISCONTINUITY' in p\nassert len(z.namelist())==4\nb=base64.b64decode(sys.argv[1]);assert z.read('media/segment-00001.ts')==b and z.read('media/segment-00002.ts')==b";const r=spawnSync(process.env.PYTHON_EXECUTABLE||'python',['-c',script,ts.toString('base64')],{input:buffer,maxBuffer:1024*1024});assert.equal(r.status,0,r.stderr?.toString()||r.error?.message);}
(async()=>{
 vendor=await fs.readFile('tests/vendor/hls-1.5.15.min.js');await fs.mkdir('work',{recursive:true});await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;process.env.TEST_HTTP_FIXTURE_PORT=String(port);const origin='https://fixture.example.com:'+port;
 const downloads=await fs.mkdtemp(path.resolve('work/player-key-downloads-'));context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/player-key-profile-')),{headless:true,acceptDownloads:true,downloadsPath:downloads});context.setDefaultTimeout(20000);
 const errors=[];context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
 const worker=context.serviceWorkers()[0],ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
 const generator=await context.newPage();await generator.goto(origin+'/generator');ts=await makeTs(generator);await fs.writeFile("work/generated-fixture.ts",ts);console.log("Fixture bytes="+ts.length);await generator.close();const cipher=createCipheriv('aes-128-cbc',key,Buffer.from('00000000000000000000000000000001','hex'));encrypted=Buffer.concat([cipher.update(ts),cipher.final()]);
 const source=await context.newPage();await source.goto(origin+'/watch');const frame=source.frames().find(f=>f.url()===origin+'/player');try{await frame.waitForFunction(()=>document.querySelector('video').readyState>=2 && document.querySelector('video').currentTime>0.1);}catch(e){console.log(await frame.evaluate(()=>({errors:fixtureErrors,state:document.querySelector('video').readyState,mediaError:document.querySelector('video').error?.message,paused:document.querySelector('video').paused,buffer:playerHls.streamController.state})));throw e;}console.log('PASS: real hls.js 1.5.15 decodes and plays locally generated AES H.264 through a custom JSON key loader');
 const originalKeyURL=await frame.evaluate(()=>Object.keys(playerHls.streamController.keyLoader.keyUriToKeyInfo)[0]);
 const helper=await context.newPage();await helper.goto(ext+'/help.html');const tab=await helper.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url===origin+'/watch'),origin);
 await helper.waitForFunction(async id=>(await chrome.storage.session.get('tab:'+id))['tab:'+id]?.items.some(i=>i.url.endsWith('/list.m3u8')),tab.id);
 const open=async()=>{const item=await helper.evaluate(async id=>(await chrome.storage.session.get('tab:'+id))['tab:'+id].items.find(i=>i.url.endsWith('/list.m3u8')),tab.id);const event=context.waitForEvent('page');await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:item.id});const p=await event;await p.waitForURL('**/hls.html#*');await p.locator('#privacy-gate').waitFor({state:'visible'});await p.locator('#privacy-ack').check();await p.locator('#privacy-continue').click();await p.waitForFunction(()=>!document.getElementById('start').disabled);await p.evaluate(async()=>{const root=await navigator.storage.getDirectory();window.testFile=await root.getFileHandle('existing.zip',{create:true});const w=await testFile.createWritable();await w.write('keep-existing');await w.close();window.showSaveFilePicker=async()=>testFile;Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.testReport=text}});});return p;};
 const read=async p=>Buffer.from(await p.evaluate(async()=>Array.from(new Uint8Array(await (await testFile.getFile()).arrayBuffer()))));
 const report=async p=>{await p.locator('#diagnostic').click();return JSON.parse(await p.evaluate(()=>testReport));};
 const finish=async p=>{await p.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료')||document.getElementById('status').classList.contains('error'));assert.ok((await p.locator('#status').textContent()).startsWith('저장 완료'),await p.locator('#status').textContent());};
 const p=await open();const before=requests.filter(r=>isKey(r.url)&&r.same).length;const extensionSegmentsBefore=requests.filter(r=>r.url==='/a.ts'&&!r.same).length;
 await p.locator('#save-method').evaluate(n=>n.open=true);await p.locator('#original').click();await p.locator('#key-preflight').waitFor({state:'visible'});
 assert.match(await p.locator('#key-preflight-status').textContent(),/1\/1개 선언 확인됨/);assert.match(await p.locator('.key-preflight-disclaimer').textContent(),/모두 확인돼도 저장 성공을 보장하지 않습니다/);
 assert.equal(requests.filter(r=>r.url==='/a.ts'&&!r.same).length,extensionSegmentsBefore,'no extension media request starts before explicit preflight continuation');
 await p.locator('#key-preflight-proceed').click();await finish(p);verifyZip(await read(p));const d=await report(p);assert.equal(d.keySource,'player-cache');assert.equal(d.keyRecovery,'success');assert.equal(d.requestMode,'extension');assert.equal(d.keyResponseFormat,'encrypted-envelope');assert.equal(requests.filter(r=>isKey(r.url)&&r.same).length,before,'encrypted key recovery never retries through the source page');assert.ok(!JSON.stringify(d).includes('fixture_key'));if(rotating){assert.ok(playlistReads>=2);assert.equal(d.playerKeyMatch,'segment-bound');assert.ok(requests.some(r=>isKey(r.url)&&origin+r.url!==originalKeyURL));}await p.setViewportSize({width:740,height:900});await p.screenshot({path:rotating?'work/rotating-key-success.png':'work/player-key-success.png',fullPage:true});console.log('PASS: '+(rotating?'changed key tokens matched by exact segment, sequence, range and IV; ':'')+'pre-save declaration snapshot is byte-free and the explicit continuation saves the exact original TS without page-loader fallback or transcoding');
 // The ZIP byte comparison ties the saved media to the fixture played above.
 // Now check a paused source and the buffered browser-download path.
 await frame.evaluate(()=>{const v=document.querySelector('video');v.pause();});
 const cdp=await context.newCDPSession(source);await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloads,eventsEnabled:true});await p.evaluate(()=>{const original=chrome.downloads.download.bind(chrome.downloads);chrome.downloads.download=o=>original({...o,saveAs:false});});await p.locator('#save-method').evaluate(n=>n.open=true);await originalSave(p,true);await finish(p);const rec=await p.evaluate(async()=>(await chrome.downloads.search({orderBy:['-startTime'],limit:1}))[0]);assert.equal(rec.state,'complete');verifyZip(await fs.readFile(rec.filename));console.log('PASS: paused but ready original player supports complete buffered ZIP with unchanged cached key bytes');
 const originals=await frame.evaluate(url=>Array.from(playerHls.streamController.keyLoader.keyUriToKeyInfo[url].decryptdata.key),originalKeyURL);assert.deepEqual(originals,Array.from(key));
 const bridge=await helper.evaluate(async({id,url})=>chrome.runtime.sendMessage({type:'READ_PLAYER_KEY',jobId:id,url}),{id:new URL(p.url()).hash.slice(1),url:origin+'/session'});assert.equal(bridge.ok,false);assert.equal(bridge.bytes,undefined);console.log('PASS: another extension page cannot read a save job key');
 const all=await helper.evaluate(()=>chrome.storage.session.get(null));assert.ok(!JSON.stringify(all).includes('fixture_key'));assert.ok(!JSON.stringify(all).includes('player-cache'));assert.ok(!JSON.stringify(all).includes(JSON.stringify(Array.from(key))));await p.close();console.log('PASS: raw key, custom response and recovery cache are absent from extension storage');
 if(rotating){
  for(const [name,change,restore] of [
   ['segment URL',"window.savedURL=f._url;window.savedRel=f.relurl;f._url=location.origin+'/different.ts';f.relurl='different.ts'","f._url=window.savedURL;f.relurl=window.savedRel"],
   ['byte range',"window.savedRange=f._byteRange;f._byteRange=[0,188]","f._byteRange=window.savedRange"],
   ['IV',"window.savedIV=f._decryptdata.iv;f._decryptdata.iv=new Uint8Array(16).fill(9)","f._decryptdata.iv=window.savedIV"]
  ]){
   await frame.evaluate(code=>{const f=playerHls.levelController._levels[0].details.fragments[0];eval(code);},change);
   const failed=await open();await originalSave(failed);await failed.waitForFunction(()=>document.getElementById('status').classList.contains('error'));assert.ok((await failed.locator('#status').textContent()).includes('HLS_PLAYER_KEY_NOT_READY'));assert.equal((await read(failed)).toString(),'keep-existing');const failedReport=await report(failed);assert.equal(failedReport.playerKeyCheck,'segment-mismatch');await failed.close();
   await frame.evaluate(code=>{const f=playerHls.levelController._levels[0].details.fragments[0];eval(code);},restore);
   console.log('PASS: changed '+name+' rejects renewed-token key binding and preserves existing file');
  }
 }
 for(const [change,code] of [
  ["window.oldURL=playerHls.url;window.oldLevels=playerHls.levelController._levels;playerHls.levelController._levels=[];playerHls.url=location.origin+'/another.m3u8'",'HLS_PLAYER_NOT_MATCHED'],
  ["playerHls.url=window.oldURL;playerHls.levelController._levels=window.oldLevels;for(const info of Object.values(playerHls.streamController.keyLoader.keyUriToKeyInfo))info.decryptdata.key=null;playerHls.config.loader=null",'HLS_PLAYER_KEY_NOT_READY'],
  ["playerHls.config.emeEnabled=true",'HLS_DRM_UNSUPPORTED']
 ]){await frame.evaluate(change);const failed=await open();await originalSave(failed);await failed.waitForFunction(()=>document.getElementById('status').classList.contains('error'));assert.ok((await failed.locator('#status').textContent()).includes(code),await failed.locator('#status').textContent());assert.equal((await read(failed)).toString(),'keep-existing');await failed.close();console.log('PASS: '+code+' preserves an existing target and never retries the custom decoder');}
 const cacheCheckPage=await open();await originalSave(cacheCheckPage);await cacheCheckPage.waitForFunction(()=>document.getElementById('status').classList.contains('error'));
 assert.match(await cacheCheckPage.locator('#retry').textContent(),/키 캐시 다시 확인/);
 await frame.evaluate(bytes=>{playerHls.levelController._levels[0].details.fragments[0]._decryptdata.key=Uint8Array.from(bytes);},Array.from(key));
 const keyRequestsBeforeCheck=requests.filter(r=>isKey(r.url)).length;
 await cacheCheckPage.locator('#retry').click();
 await cacheCheckPage.waitForFunction(()=>document.getElementById('task-state').dataset.state==='ready'&&document.getElementById('status').textContent().includes('키를 확인해 저장 탭 메모리에 준비했습니다'));
 assert.equal(requests.filter(r=>isKey(r.url)).length,keyRequestsBeforeCheck,'cache recheck does not request the key URL');
 assert.equal(await cacheCheckPage.locator('#retry').isHidden(),true);
 assert.match(await cacheCheckPage.locator('#status').textContent(),/저장 탭 메모리에 준비했습니다/);
 await frame.evaluate(()=>{for(const info of Object.values(playerHls.streamController.keyLoader.keyUriToKeyInfo))if(info.decryptdata)info.decryptdata.key=null;for(const level of playerHls.levelController._levels)for(const fragment of level.details.fragments)if(fragment._decryptdata)fragment._decryptdata.key=null;});
 await cacheCheckPage.locator('#start').click();await finish(cacheCheckPage);
 const cachedKeyMp4=await read(cacheCheckPage);assert.equal(cachedKeyMp4.toString('ascii',4,8),'ftyp','staged key must complete the MP4 after the source cache is cleared');
 assert.equal(requests.filter(r=>isKey(r.url)).length,keyRequestsBeforeCheck,'the one-use staged key bypasses a second key URL request');
 const cacheReport=await report(cacheCheckPage);assert.equal(cacheReport.keySource,'player-cache');assert.equal(cacheReport.keyRecovery,'success');
 console.log('PASS: explicit cache recheck imports a non-extractable one-use key; full MP4 save succeeds after source key cache is cleared and sends no key URL request');
 await cacheCheckPage.close();
 const retryPage=await open();await originalSave(retryPage);await retryPage.waitForFunction(()=>document.getElementById('status').classList.contains('error'));
 assert.ok((await retryPage.locator('#status').textContent()).includes('HLS_PLAYER_KEY_NOT_READY'));
 await retryPage.locator('#page-retry').waitFor({state:'visible'});assert.match(await retryPage.locator('#page-retry').textContent(),/처음부터 다시 저장/);
 const pageKeyCount=requests.filter(r=>isKey(r.url)&&r.same).length;await retryPage.locator('#page-retry').click();
 await retryPage.waitForFunction(()=>document.getElementById('task-state').dataset.state==='preparing');
 await retryPage.waitForFunction(()=>document.getElementById('task-state').dataset.state==='error'&&document.getElementById('status').textContent().includes('HLS_PLAYER_KEY_NOT_READY'));
 const retryReport=await report(retryPage);assert.equal(retryReport.requestMode,'original-page');assert.equal(retryReport.errorCode,'HLS_PLAYER_KEY_NOT_READY');
 const pageKeyRequests=requests.filter(r=>isKey(r.url)&&r.same).slice(pageKeyCount);assert.equal(pageKeyRequests.length,1,'only the user-triggered page-fetch path starts one same-origin key request');
 assert.match(pageKeyRequests[0].referer,/\/player(?:\?|$)/,'same-origin key request follows the browser referrer policy');
 assert.equal(await retryPage.locator('#page-retry').isHidden(),true);await retryPage.close();console.log('PASS: encrypted-envelope failure exposes a disclosed, user-triggered retry; source Loader remains unused and redirects stay blocked');
 await frame.evaluate(()=>{playerHls.config.emeEnabled=false;});
 const changed=await open();await frame.goto(origin+'/gone');await originalSave(changed);await changed.waitForFunction(()=>document.getElementById('status').classList.contains('error'));assert.equal((await read(changed)).toString(),'keep-existing');await changed.close();console.log('PASS: replaced source document cannot provide a key or commit saved bytes');
 await helper.waitForFunction(async()=>!(await chrome.declarativeNetRequest.getSessionRules()).length);assert.deepEqual(errors,[]);console.log('PASS: request rules are removed and no browser JavaScript errors remain');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await context?.close();server.closeAllConnections();await new Promise(r=>server.close(r));delete process.env.TEST_HTTP_FIXTURE_PORT;});



