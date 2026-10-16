const {launchExtensionContext}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const extension=path.resolve(process.env.EXTENSION_DIR || 'extension');
let webm,context;
const log=[];
const server=http.createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store');
  if(req.url==='/source') {res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><title>사이트 제목</title><h1>프레임 교체 테스트</h1><iframe src="/frame"></iframe>');return;}
  if(req.url.startsWith('/frame')) {
    const params=new URL(req.url,'http://fixture').searchParams;
    const clip='/clip.webm?token='+encodeURIComponent(params.get('token') || 'private-token');
    res.setHeader('Content-Type','text/html');res.setHeader('Set-Cookie','fixture=1; HttpOnly; SameSite=Strict; Path=/');
    res.end(params.has('shadow') ? `<!doctype html><div id="host"></div><script>
      const outer=document.getElementById('host').attachShadow({mode:'closed'});
      const inner=document.createElement('section');outer.append(inner);const root=inner.attachShadow({mode:'open'});
      const video=globalThis.fixtureVideo=document.createElement('video');video.controls=true;video.muted=true;video.loop=true;video.src=${JSON.stringify(clip)};root.append(video);
    </script>` : `<!doctype html><video controls muted loop src="${clip}"></video>`);return;
  }
  if(req.url.startsWith('/clip.webm')) {
    const allowed=req.headers['sec-fetch-site']==='same-origin' && req.headers.cookie?.includes('fixture=1');
    log.push({allowed:!!allowed,referer:req.headers.referer});
    if(!allowed){res.writeHead(403,{'Content-Type':'text/html'});res.end('Forbidden');return;}
    res.setHeader('Content-Type','video/webm');res.end(webm);return;
  }
  res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>다른 페이지</title>');
});
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
  context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/source-profile-')),{
    executablePath:require('./runtime.cjs').executablePath,headless:true,
    args:['--autoplay-policy=no-user-gesture-required']
  });context.setDefaultTimeout(15000);
  const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');const ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
  const errors=[];context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
  const generator=await context.newPage();webm=Buffer.from(await generator.evaluate(async()=>{
    const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;const ctx=canvas.getContext('2d');
    const recorder=new MediaRecorder(canvas.captureStream(12),{mimeType:'video/webm;codecs=vp8'}),chunks=[];
    const done=new Promise(resolve=>{recorder.ondataavailable=e=>chunks.push(e.data);recorder.onstop=resolve;});recorder.start();
    for(let i=0;i<16;i++){ctx.fillStyle='#276c50';ctx.fillRect(0,0,320,180);ctx.fillStyle='white';ctx.fillRect(15+i*12,60,30,30);await new Promise(resolve=>setTimeout(resolve,85));}
    recorder.stop();await done;return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
  }));await generator.close();
  const source=await context.newPage();await source.goto(origin+'/source');
  const play=async()=>{const video=source.frameLocator('iframe').locator('video');await video.evaluate(v=>v.play());await video.evaluate(v=>new Promise(resolve=>{if(v.currentTime>0)resolve();else v.addEventListener('timeupdate',resolve,{once:true});}));};
  await play();
  const tab=await worker.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url===origin+'/source'),origin);
  const helper=await context.newPage();await helper.goto(ext+'/help.html');
  await helper.waitForFunction(async id=>(await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`]?.items.some(i=>i.kind==='file'),tab.id);
  const item=await worker.evaluate(async id=>(await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`].items.find(i=>i.kind==='file'),tab.id);
  const event=context.waitForEvent('page');await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'DOWNLOAD',tabId,id}),{tabId:tab.id,id:item.id});
  const saved=await event;await saved.waitForURL('**/file.html#*');await saved.waitForFunction(()=>!document.getElementById('start').disabled);
  const jobId=saved.url().split('#')[1];const getJob=()=>worker.evaluate(async id=>(await chrome.storage.session.get(`job:${id}`))[`job:${id}`],jobId);
  const old=await getJob();assert.ok(old.sourceDocument.frameId>0);assert.equal(old.sourcePageURL,origin+'/source');
  for (const type of ['FIND_FILE_SOURCES','SELECT_FILE_SOURCE']) {
    const denied=await helper.evaluate(({type,jobId})=>chrome.runtime.sendMessage({type,jobId,candidateId:'invented'}),{type,jobId});
    assert.equal(denied.code,'SOURCE_JOB_EXPIRED');
  }
  await saved.evaluate(async()=>{
    const root=await navigator.storage.getDirectory();globalThis.testFile=await root.getFileHandle('source-test.webm',{create:true});window.showSaveFilePicker=async()=>globalThis.testFile;
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>globalThis.report=value}});
  });
  const run=async()=>{await saved.locator('#start').click();await saved.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료')||document.getElementById('status').classList.contains('error'));await saved.locator('#diagnostic').click();return JSON.parse(await saved.evaluate(()=>globalThis.report));};
  const verifyBytes=async()=>assert.ok(Buffer.from(await saved.evaluate(async()=>Array.from(new Uint8Array(await (await globalThis.testFile.getFile()).arrayBuffer())))).equals(webm));
  await source.evaluate(()=>{const next=document.createElement('iframe');next.src='/frame';document.querySelector('iframe').replaceWith(next);});await play();
  let report=await run();assert.equal(report.errorCode,'',JSON.stringify(report));assert.equal(report.sourceResolution,'rediscovered-frame');assert.equal(report.initialSourceError,'SOURCE_FRAME_GONE');await verifyBytes();
  const renewed=await getJob();assert.notEqual(renewed.sourceDocument.documentId,old.sourceDocument.documentId);assert.notEqual(renewed.sourceDocument.frameId,old.sourceDocument.frameId);
  console.log('PASS: playing iframe replaced while save tab stays open; exact media rediscovered and full file saved');
  const [main]=await helper.evaluate(tabId=>chrome.scripting.executeScript({target:{tabId,frameIds:[0]},func:()=>location.href}),tab.id);
  await worker.evaluate(({jobId,tabId,main})=>chrome.storage.session.get(`job:${jobId}`).then(data=>chrome.storage.session.set({[`job:${jobId}`]:{...data[`job:${jobId}`],sourceDocument:{tabId,frameId:0,documentId:main.documentId}}})),{jobId,tabId:tab.id,main});
  report=await run();assert.equal(report.errorCode,'');assert.equal(report.sourceResolution,'rediscovered-frame');assert.equal(report.initialSourceError,'SOURCE_NOT_FOUND');await verifyBytes();
  console.log('PASS: incorrect but live source frame repaired without fetching from an unrelated document');
  await worker.evaluate(jobId=>chrome.storage.session.get(`job:${jobId}`).then(data=>chrome.storage.session.set({[`job:${jobId}`]:{...data[`job:${jobId}`],sourceDocument:null}})),jobId);
  report=await run();assert.equal(report.errorCode,'');assert.equal(report.sourceResolution,'rediscovered-frame');await verifyBytes();
  console.log('PASS: missing frame metadata recovered within the recorded source tab');
  await worker.evaluate(()=>{
    const original=chrome.scripting.executeScript.bind(chrome.scripting);
    chrome.scripting.executeScript=async options=>{
      if(options.func?.name==='inspectMediaSource' && globalThis.delaySourceProbe) {
        globalThis.sourceProbeEntered=true;
        await new Promise(resolve=>setTimeout(resolve,400));
      }
      return original(options);
    };
    globalThis.delaySourceProbe=true;
  });
  const beforeCancel=log.filter(entry=>entry.allowed).length;
  await saved.locator('#start').click();
  for(let i=0;i<100;i++){if(await worker.evaluate(()=>!!globalThis.sourceProbeEntered))break;await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal(await worker.evaluate(()=>!!globalThis.sourceProbeEntered),true);
  await saved.locator('#cancel').click();await saved.waitForFunction(()=>document.getElementById('status').textContent.includes('취소했습니다'));
  assert.equal(log.filter(entry=>entry.allowed).length,beforeCancel);await verifyBytes();
  await worker.evaluate(()=>{globalThis.delaySourceProbe=false;});
  console.log('PASS: cancel during source-frame probing prevents the pending media request');
  const replace=async route=>{
    await source.evaluate(route=>{const next=document.createElement('iframe');next.src=route;document.querySelector('iframe').replaceWith(next);},route);
    await play();
  };
  await saved.locator('#save-title').fill('사용자가 고른 저장 제목');
  await replace('/frame?token=renewed-private-token');
  const beforeChanged=log.filter(entry=>entry.allowed).length;
  report=await run();assert.equal(report.errorCode,'SOURCE_NOT_FOUND');assert.equal(report.initialSourceError,'SOURCE_FRAME_GONE');
  await saved.locator('#source-candidates button').waitFor();
  const forged=await saved.evaluate(jobId=>chrome.runtime.sendMessage({type:'SELECT_FILE_SOURCE',jobId,candidateId:'invented',url:'https://unrelated.invalid/clip.mp4'}),jobId);
  assert.equal(forged.code,'SOURCE_SELECTION_STALE');
  assert.equal(log.filter(entry=>entry.allowed).length,beforeChanged);assert.equal((await getJob()).url,old.url);await verifyBytes();
  assert.equal(report.sourceVideoCount,1);assert.equal(report.sourcePlayingCount,1);
  await saved.screenshot({path:'work/source-v18-candidates.png',fullPage:true});
  await saved.locator('#source-candidates button').click();await saved.waitForFunction(()=>document.getElementById('status').textContent.startsWith('현재 영상에 연결'));
  assert.equal(await saved.locator('#save-title').inputValue(),'사용자가 고른 저장 제목');
  assert.ok((await getJob()).url.endsWith('renewed-private-token'));
  report=await run();assert.equal(report.errorCode,'');assert.equal(report.sourceSelection,'current-player');await verifyBytes();
  console.log('PASS: removed iframe plus changed URL reproduces SOURCE_NOT_FOUND; explicit current-player selection saves exact bytes and retains the edited title');
  await saved.locator('#find-source').click();await saved.locator('#source-candidates button').waitFor();
  const selectedURL=(await getJob()).url;
  await replace('/frame?token=third-private-token');
  await saved.locator('#source-candidates button').click();
  await saved.waitForFunction(()=>document.getElementById('source-status').textContent.includes('다시 바뀌었습니다'));
  assert.equal((await getJob()).url,selectedURL);await verifyBytes();
  await saved.locator('#find-source').click();await saved.locator('#source-candidates button').waitFor();
  await saved.locator('#source-candidates button').click();await saved.waitForFunction(()=>document.getElementById('status').textContent.startsWith('현재 영상에 연결'));
  report=await run();assert.equal(report.errorCode,'');await verifyBytes();
  console.log('PASS: candidate that changes after discovery is rejected; refreshing reconnects only after a new selection');
  await source.evaluate(()=>{const next=document.createElement('iframe');next.src='/frame?shadow=1&token=third-private-token';document.querySelector('iframe').replaceWith(next);});
  await source.waitForFunction(()=>document.querySelector('iframe')?.contentWindow?.fixtureVideo?.readyState>=2);
  const shadowFrame=source.frames().find(frame=>frame.url().includes('shadow=1'));
  await shadowFrame.evaluate(()=>globalThis.fixtureVideo.play());
  report=await run();assert.equal(report.errorCode,'');assert.equal(report.sourceResolution,'rediscovered-frame');assert.equal(report.sourceEvidence,'player');assert.equal(report.sourceShadowRoots,2);await verifyBytes();
  assert.equal(await shadowFrame.evaluate(()=>document.querySelectorAll('video').length),0);
  console.log('PASS: nested open and closed Shadow DOM player found in the replacement frame and downloaded through the original page');
  await shadowFrame.evaluate(()=>{globalThis.fixtureVideo.pause();globalThis.fixtureVideo.remove();performance.clearResourceTimings();});
  report=await run();assert.equal(report.errorCode,'');assert.equal(report.sourceEvidence,'resource-history');await verifyBytes();
  assert.equal(JSON.stringify(report).includes('third-private-token'),false);
  console.log('PASS: exact media history in the same document survives removed player and cleared resource timings');
  await source.goto(origin+'/different');const before=log.filter(entry=>entry.allowed).length;
  report=await run();assert.equal(report.errorCode,'SOURCE_CHANGED');assert.equal(report.sourceCheck,'page-check');assert.equal(log.filter(entry=>entry.allowed).length,before);await verifyBytes();
  console.log('PASS: navigation to another top page never fetches old media or overwrites the saved file');
  await source.close();report=await run();assert.equal(report.errorCode,'SOURCE_TAB_CLOSED');assert.equal(report.sourceCheck,'tab-check');await verifyBytes();
  assert.equal(JSON.stringify(report).includes('private-token'),false);assert.equal(JSON.stringify(report).includes('/source'),false);assert.equal(JSON.stringify(report).includes('프레임 교체'),false);
  console.log('PASS: closed tab has a distinct accurate error; diagnostic excludes private URL/title data');
  await saved.close();await helper.waitForFunction(async()=>!(await chrome.declarativeNetRequest.getSessionRules()).length);assert.deepEqual(errors,[]);
  console.log('PASS: rules cleaned up and no browser JavaScript errors');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await context?.close();await new Promise(resolve=>server.close(resolve));});
