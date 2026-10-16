const {launchExtensionContext}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),{createCipheriv}=require('node:crypto'),{spawnSync}=require('node:child_process');
const makeTs=require('./hls-fixture.cjs');
const keys=[Buffer.alloc(16,1),Buffer.alloc(16,2),Buffer.alloc(16,3)];let ts,vendor,context,token=0;const requests=[];
const server=http.createServer((req,res)=>{
 const u=new URL(req.url,'https://fixture.example.com'),p=Number(u.searchParams.get('p'));
 const page=req.headers['sec-fetch-site']==='same-origin';requests.push({path:u.pathname,p,page});res.setHeader('Cache-Control','no-store');
 if(u.pathname==='/hls.js'){res.setHeader('Content-Type','text/javascript');return res.end(vendor);}
 if(u.pathname==='/generate'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end('<!doctype html><meta charset="utf-8"><title>synthetic media generator</title>');}
 if(u.pathname==='/watch'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end('<!doctype html><meta charset="utf-8"><title>synthetic key fixture</title><iframe src="/player"></iframe>');}
 if(u.pathname==='/player'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(`<!doctype html><video controls muted></video><script src="/hls.js"></script><script>
 class FixtureLoader extends Hls.DefaultConfig.loader{load(context,config,callbacks){if(!new URL(context.url).pathname.endsWith('/v/session'))return super.load(context,config,callbacks);super.load(context,config,{...callbacks,onSuccess:(response,...rest)=>{const body=JSON.parse(new TextDecoder().decode(response.data));response.data=Uint8Array.from(atob(body.fixture_key),x=>x.charCodeAt(0)).buffer;callbacks.onSuccess(response,...rest);}});}}
 const video=document.querySelector('video'),hls=new Hls({loader:FixtureLoader,maxBufferLength:3,maxMaxBufferLength:3});video._l5={hls};window.playerHls=hls;hls.loadSource(location.origin+'/list.m3u8');hls.attachMedia(video);hls.on(Hls.Events.MANIFEST_PARSED,()=>video.play().catch(()=>{}));</script>`);}
 if(u.pathname==='/list.m3u8'){
  const next=++token,lines=['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:2','#EXT-X-DISCONTINUITY'];
  for(let i=0;i<339;i++){if(i%113===0)lines.push('#EXT-X-KEY:METHOD=AES-128,URI="/v/session?v=fixture&p='+Math.floor(i/113+1)+'&t='+next+'&e='+next+'"');lines.push('#EXTINF:2,','/segment-'+i+'.ts');}
  lines.push('#EXT-X-ENDLIST');res.setHeader('Content-Type','application/vnd.apple.mpegurl');return res.end(lines.join('\n'));
 }
 if(u.pathname==='/v/session'){const body={bytecode_cipher:'synthetic',bytecode_nonce:'synthetic',session_seed:'synthetic',encrypted_key:'synthetic',key_length:16,version:5,fixture_key:keys[p-1].toString('base64')};res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(body));}
 if(/^\/segment-\d+\.ts$/.test(u.pathname)){const n=Number(u.pathname.match(/\d+/)[0]),iv=Buffer.alloc(16);iv.writeUInt32BE(n,12);const cipher=createCipheriv('aes-128-cbc',keys[Math.floor(n/113)],iv);res.setHeader('Content-Type','application/octet-stream');return res.end(Buffer.concat([cipher.update(ts),cipher.final()]));}
 res.writeHead(404);res.end();
});

(async()=>{
 vendor=await fs.readFile('tests/vendor/hls-1.5.15.min.js');await fs.mkdir('work',{recursive:true});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const port=server.address().port;process.env.TEST_HTTP_FIXTURE_PORT=String(port);const origin=`https://fixture.example.com:${port}`;
 context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/midstream-profile-')),{headless:true});context.setDefaultTimeout(30000);
 const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker'),ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
 const generator=await context.newPage();await generator.goto(origin+'/generate');ts=await makeTs(generator);await generator.close();
 const source=await context.newPage();await source.goto(origin+'/watch');const frame=source.frames().find(item=>item.url()===origin+'/player');
 await frame.waitForFunction(()=>document.querySelector('video').currentTime>0.1&&document.querySelector('video').readyState>=2);
 await frame.evaluate(()=>{document.querySelector('video').pause();playerHls.stopLoad();});
 const initial=await frame.evaluate(()=>({time:document.querySelector('video').currentTime,keyCount:Object.keys(playerHls.streamController.keyLoader.keyUriToKeyInfo).length}));
 assert.equal(initial.keyCount,1,'playback has only the first AES key cached');
 const helper=await context.newPage();await helper.goto(ext+'/help.html');const tab=await helper.evaluate(async url=>(await chrome.tabs.query({})).find(item=>item.url===url),origin+'/watch');assert.ok(tab?.id);
 await helper.waitForFunction(async id=>(await chrome.storage.session.get('tab:'+id))['tab:'+id]?.items.some(item=>item.url.endsWith('/list.m3u8')),tab.id);
 const item=await helper.evaluate(async id=>(await chrome.storage.session.get('tab:'+id))['tab:'+id].items.find(value=>value.url.endsWith('/list.m3u8')),tab.id);
 const pageEvent=context.waitForEvent('page');await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:item.id});
 const save=await pageEvent;await save.waitForURL('**/hls.html#*');await save.locator('#privacy-gate').waitFor({state:'visible'});await save.locator('#privacy-ack').check();await save.locator('#privacy-continue').click();
 await save.waitForFunction(()=>document.getElementById('task-state').dataset.state==='ready'||document.getElementById('task-state').dataset.state==='error');assert.equal(await save.locator('#task-state').getAttribute('data-state'),'ready',await save.locator('#status').textContent());
 await save.evaluate(async()=>{const root=await navigator.storage.getDirectory();window.testFile=await root.getFileHandle('existing.zip',{create:true});const writable=await testFile.createWritable();await writable.write('keep-existing');await writable.close();window.showSaveFilePicker=async()=>testFile;Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>window.reportText=value}});const send=chrome.runtime.sendMessage.bind(chrome.runtime);window.keyReads=0;chrome.runtime.sendMessage=(message,...args)=>{if(message?.type==='READ_PLAYER_KEY')window.keyReads++;return send(message,...args);};});
 const pageKeyCountBefore=requests.filter(request=>request.page&&request.path==='/v/session'&&request.p===2).length;
 await save.locator('#save-method').evaluate(node=>node.open=true);await save.locator('#original').click();await save.locator('#key-preflight').waitFor({state:'visible'});
 assert.match(await save.locator('.key-preflight-disclaimer').textContent(),/저장 성공을 보장하지 않습니다/);
 await save.locator('#key-preflight-proceed').click();
 await save.waitForFunction(()=>document.getElementById('status').textContent.includes('메모리 캐시에서 이 구간의 AES 키를 기다립니다'));
 assert.ok(await save.evaluate(()=>window.keyReads>=2),'the extension first observes a missing segment-bound key');
 const seeded=await frame.evaluate(values=>{
  const hls=window.playerHls,levels=hls.levelController._levels||hls.levelController.levels;
  const fragment=levels[0].details.fragments.find(item=>item.sn===113);
  const decryptdata=fragment?._decryptdata||fragment?.levelkeys?.identity;
  if(!decryptdata)return false;
  decryptdata.key=Uint8Array.from(values);
  hls.streamController.keyLoader.keyUriToKeyInfo[decryptdata.uri]={decryptdata,mediaKeySessionContext:null};
  return true;
 },Array.from(keys[1]));
 assert.equal(seeded,true,'the synthetic source player cache is populated without issuing a request');
 await save.waitForFunction(()=>document.getElementById('task-state').dataset.state==='complete');
 assert.match(await save.locator('#status').textContent(),/저장 완료/);
 assert.ok(await save.evaluate(()=>window.keyReads>=3),'the existing source cache is re-checked until the key appears');
 assert.equal(requests.filter(request=>request.page&&request.path==='/v/session'&&request.p===2).length,pageKeyCountBefore,'extension never starts a second key request through the page loader');
 assert.equal(requests.filter(request=>!request.page&&request.path==='/v/session'&&request.p===2).length,1,'only the user-approved direct HLS key response is inspected');
 const saved=Buffer.from(await save.evaluate(async()=>Array.from(new Uint8Array(await (await testFile.getFile()).arrayBuffer()))));
 const check=spawnSync(process.env.PYTHON_EXECUTABLE||'python',['-c',"import sys,io,zipfile,base64\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()));assert z.testzip() is None\np=z.read('playlist.m3u8').decode();assert '#EXT-X-DISCONTINUITY' in p\nn=z.namelist();assert len([x for x in n if x.endswith('.ts')])==339\nexpected=base64.b64decode(sys.argv[1]);assert z.read('media/segment-00114.ts')==expected\nprint('ZIP CRC, segment count and decrypted segment bytes verified')",ts.toString('base64')],{input:saved,maxBuffer:1024*1024});
 assert.equal(check.status,0,check.stderr?.toString()||check.error?.message);console.log(check.stdout.toString().trim());
 const after=await frame.evaluate(()=>({time:document.querySelector('video').currentTime,keyCount:Object.keys(playerHls.streamController.keyLoader.keyUriToKeyInfo).length,paused:document.querySelector('video').paused}));
 assert.equal(after.keyCount,1);assert.equal(after.paused,true);assert.ok(Math.abs(after.time-initial.time)<0.1);
 await save.close();await helper.waitForFunction(async()=>!(await chrome.declarativeNetRequest.getSessionRules()).length);
 const stored=JSON.stringify(await helper.evaluate(()=>chrome.storage.session.get(null)));assert.ok(!stored.includes(keys[1].toString('base64')));
 console.log('PASS: Chrome '+(await context.browser().version())+' waits for the exact key in the bound source-player memory cache and resumes the encrypted ZIP save');
 console.log('PASS: the extension adds no player-key URL request; source playback and request rules are unchanged/cleaned up');
 await helper.close();await source.close();
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await context?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));delete process.env.TEST_HTTP_FIXTURE_PORT;});
