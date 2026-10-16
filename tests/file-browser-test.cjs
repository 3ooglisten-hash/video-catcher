const {launchExtensionContext}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const extension=path.resolve(process.env.EXTENSION_DIR || 'extension');
let webm,context,deny=false,slow=false;
const log=[];
const server=http.createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store');
  if(req.url==='/source') {
    res.setHeader('Content-Type','text/html; charset=utf-8');res.setHeader('Set-Cookie','fixture=1; HttpOnly; SameSite=Strict; Path=/');
    res.end('<!doctype html><title>사이트 제목</title><h1>테스트 영상 제목</h1><video controls muted src="/clip.webm?token=private-token"></video>');return;
  }
  if(req.url.startsWith('/clip.webm')) {
    const source=req.headers['sec-fetch-site']==='same-origin' && req.headers.cookie?.includes('fixture=1');
    log.push({source:!!source,referer:!!req.headers.referer,denied:!source||deny});
    if(!source||deny) {res.writeHead(403,{'Content-Type':'text/html'});res.end('<html><script>window.RESPONSE_EXECUTED=true</script>private-token</html>');return;}
    res.setHeader('Content-Type','video/webm');res.setHeader('Content-Length',webm.length);
    if(slow) {res.write(webm.subarray(0,65536));const timer=setTimeout(()=>res.end(webm.subarray(65536)),10000);res.on('close',()=>clearTimeout(timer));return;}
    res.end(webm);return;
  }
  res.writeHead(404);res.end();
});
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  const downloadDir=await fs.mkdtemp(path.resolve('work/file-downloads-'));
  context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/file-profile-')),{
    executablePath:require('./runtime.cjs').executablePath,headless:true,acceptDownloads:true,
    downloadsPath:downloadDir,
    args:['--autoplay-policy=no-user-gesture-required']
  });context.setDefaultTimeout(15000);
  const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');
  const ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
  const errors=[];context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
  const generator=await context.newPage();
  webm=Buffer.from(await generator.evaluate(async()=>{
    const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;
    const ctx=canvas.getContext('2d'),recorder=new MediaRecorder(canvas.captureStream(12),{mimeType:'video/webm;codecs=vp8',videoBitsPerSecond:4000000});
    const chunks=[],done=new Promise(resolve=>{recorder.ondataavailable=e=>chunks.push(e.data);recorder.onstop=resolve;});
    recorder.start();
    for(let i=0;i<24;i++){const frame=ctx.createImageData(320,180);for(let j=0;j<frame.data.length;j+=4){frame.data[j]=Math.random()*256;frame.data[j+1]=Math.random()*256;frame.data[j+2]=Math.random()*256;frame.data[j+3]=255;}ctx.putImageData(frame,0,0);await new Promise(r=>setTimeout(r,85));}
    recorder.stop();await done;return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
  }));await generator.close();assert.ok(webm.length>65536);
  const source=await context.newPage();await source.goto(origin+'/source');
  const cdp=await context.newCDPSession(source);await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloadDir,eventsEnabled:true});
  await source.locator('video').evaluate(v=>v.play());await source.waitForFunction(()=>document.querySelector('video').currentTime>0);
  const tab=await worker.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url===origin+'/source'),origin);
  const helper=await context.newPage();await helper.goto(ext+'/help.html');
  await helper.waitForFunction(async id=>(await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`]?.items.some(i=>i.kind==='file'),tab.id);
  const item=await worker.evaluate(async id=>(await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`].items.find(i=>i.kind==='file'),tab.id);
  assert.equal(item.requestContext.observed,true);assert.ok(item.requestContext.referer);
  const event=context.waitForEvent('page');await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'DOWNLOAD',tabId,id}),{tabId:tab.id,id:item.id});
  const saved=await event;await saved.waitForURL('**/file.html#*');await saved.waitForFunction(()=>!document.getElementById('start').disabled);
  assert.equal(await saved.locator('#save-title').inputValue(),'테스트 영상 제목');
  await saved.locator('#save-title').fill('수정한 저장 제목');
  assert.match(await saved.locator('#filename-preview').textContent(),/수정한 저장 제목\.webm/);
  await saved.evaluate(async()=>{
    const root=await navigator.storage.getDirectory();globalThis.testFile=await root.getFileHandle('fixture.webm',{create:true});
    globalThis.pickers=[];window.showSaveFilePicker=async options=>{globalThis.pickers.push(options.suggestedName);return globalThis.testFile;};
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>globalThis.testReport=text}});
    const download=chrome.downloads.download.bind(chrome.downloads);chrome.downloads.download=options=>{globalThis.downloadOptions=options;return download({...options,saveAs:false});};
  });
  const waitDone=()=>saved.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료')||document.getElementById('status').classList.contains('error'));
  const report=async()=>{await saved.locator('#diagnostic').click();return JSON.parse(await saved.evaluate(()=>globalThis.testReport));};
  const fileBytes=async()=>Buffer.from(await saved.evaluate(async()=>Array.from(new Uint8Array(await (await globalThis.testFile.getFile()).arrayBuffer()))));
  await saved.locator('#start').click();await waitDone();
  assert.ok((await saved.locator('#status').textContent()).startsWith('저장 완료'),await saved.locator('#status').textContent());
  assert.ok((await fileBytes()).equals(webm));assert.deepEqual(await saved.evaluate(()=>globalThis.pickers),['수정한 저장 제목.webm']);
  let details=await report();assert.equal(details.requestMode,'original-page');assert.equal(details.firstAttempt.errorCode,'LOCAL_NETWORK_BLOCKED');assert.equal(details.refererCaptured,true);
  assert.equal(details.errorCode,'');assert.equal(JSON.stringify(details).includes('private-token'),false);assert.equal(JSON.stringify(details).includes('수정한'),false);
  await saved.screenshot({path:path.resolve('work/file-v15-preview.png'),fullPage:true});
  console.log('PASS: local extension request is blocked and the observed original-page stream preserves Referer; single picker, edited filename, exact WebM bytes');
  await saved.locator('#save-method').evaluate(n=>n.open=true);await saved.locator('#fallback').click();await waitDone();
  const recorded=await saved.evaluate(async()=>(await chrome.downloads.search({orderBy:['-startTime'],limit:1}))[0]);
  assert.equal(recorded.state,'complete');assert.ok((await fs.readFile(recorded.filename)).equals(webm));
  // CDP's download delegate chooses its own target name. Assert the filename
  // passed to the real extension API; the picker name is verified above.
  assert.equal(await saved.evaluate(()=>globalThis.downloadOptions.filename),'수정한 저장 제목.webm');
  console.log('PASS: buffered download also uses original page and preserves the title');
  const jobId=saved.url().split('#')[1];
  const deniedOther=await helper.evaluate(({jobId,url})=>chrome.runtime.sendMessage({type:'PAGE_TRANSFER',jobId,transferId:crypto.randomUUID(),action:'begin',url}),{jobId,url:item.url});
  assert.equal(deniedOther.ok,false);
  const deniedURL=await saved.evaluate(({jobId,url})=>chrome.runtime.sendMessage({type:'PAGE_TRANSFER',jobId,transferId:crypto.randomUUID(),action:'begin',url}),{jobId,url:origin+'/unrelated.webm'});
  assert.equal(deniedURL.ok,false);
  deny=true;await saved.locator('#start').click();await waitDone();details=await report();
  assert.equal(details.errorCode,'HTTP_403');assert.equal(details.requestMode,'original-page');assert.equal(details.httpStatus,403);assert.equal(details.stage,'file-fetch');assert.equal(details.responseType,'text/html');assert.equal(details.bytesReceived,0);
  assert.ok((await fileBytes()).equals(webm),'existing file preserved after refusal');
  assert.equal(await source.evaluate(()=>!!window.RESPONSE_EXECUTED),false);assert.equal(await saved.evaluate(()=>!!window.RESPONSE_EXECUTED),false);
  console.log('PASS: original-page 403 preserves existing file; final and first errors remain distinct; job/URL isolation and HTML safety');
  deny=false;slow=true;
  const sourceEmpty=()=>helper.waitForFunction(async tabId=>{
    const result=await chrome.scripting.executeScript({target:{tabId},func:()=>globalThis.__videoCatcherPageTransfers?.size||0});return result[0].result===0;
  },tab.id);
  await saved.locator('#start').click();
  await saved.waitForFunction(()=>document.getElementById('status').textContent.includes('64.0 KB'));
  await saved.locator('#cancel').click();await saved.waitForFunction(()=>document.getElementById('status').textContent.includes('취소했습니다'));
  await sourceEmpty();assert.ok((await fileBytes()).equals(webm),'cancel preserves existing file');
  console.log('PASS: cancellation closes original-page stream without committing a partial file');
  await saved.locator('#start').click();await saved.waitForFunction(()=>document.getElementById('status').textContent.includes('64.0 KB'));
  await saved.close();await sourceEmpty();
  await helper.waitForFunction(async()=>!(await chrome.declarativeNetRequest.getSessionRules()).length);
  console.log('PASS: closing the save tab clears original-page transfer and request rules');
  assert.ok(log.every(r=>r.source),'the extension must not cause a cookie-less cross-origin fixture request');assert.ok(log.some(r=>r.source&&r.referer&&!r.denied));assert.ok(log.some(r=>r.source&&r.denied));assert.deepEqual(errors,[]);
  console.log('PASS: source video played; browser applies its own request context; no page JavaScript errors');
})().catch(error=>{console.error(error);console.log(log);process.exitCode=1;}).finally(async()=>{await context?.close();await new Promise(resolve=>server.close(resolve));});
