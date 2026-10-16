const originalSave=require('./original-save.cjs');
const {launchExtensionContext}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const extension=path.resolve(process.env.EXTENSION_DIR || 'extension'),count=267,size=188*11360,total=count*size;
const packet=Buffer.alloc(size,13);for(let i=0;i<size;i+=188)packet[i]=0x47;
const playlist='#EXTM3U\n#EXT-X-TARGETDURATION:2\n'+Array.from({length:count},(_,i)=>`#EXTINF:1,\npart-${i}.jpg\n`).join('')+'#EXT-X-ENDLIST\n';
let context,profile,received=0;
const server=http.createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store');
  if(req.url==='/source') {res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><title>영상 테스트</title><h1>대용량 HLS 테스트</h1><script>fetch("/large.m3u8").then(r=>r.text()).then(()=>window.__fixtureReady=true)</script>');return;}
  if(req.url==='/large.m3u8'){res.setHeader('Content-Type','application/vnd.apple.mpegurl');res.end(playlist);return;}
  const match=req.url.match(/^\/part-(\d+)\.jpg$/);
  if(match){const bytes=Buffer.from(packet);bytes[1]=Number(match[1])%251+1;res.setHeader('Content-Type','image/jpeg');res.setHeader('Content-Length',bytes.length);res.end(bytes);received++;return;}
  res.writeHead(404);res.end();
});
(async()=>{
  assert.ok(251*size<512*1024*1024 && 252*size>512*1024*1024,'old limit reproduces at segment 252');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
  profile=await fs.mkdtemp(path.resolve('work/hls-large-profile-'));
  context=await launchExtensionContext(profile,{executablePath:require('./runtime.cjs').executablePath,headless:true,
    args:[]});context.setDefaultTimeout(30000);
  const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');const ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
  const errors=[];context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
  const source=await context.newPage();await source.goto(origin+'/source');
  await source.waitForFunction(()=>window.__fixtureReady===true);
  const tab=await worker.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url===origin+'/source'),origin);
  const helper=await context.newPage();await helper.goto(ext+'/help.html');
  await helper.waitForFunction(async id=>(await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`]?.items.some(i=>i.kind==='hls'),tab.id);
  const item=await worker.evaluate(async id=>(await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`].items.find(i=>i.kind==='hls'),tab.id);
  const event=context.waitForEvent('page');await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:item.id});
  const saved=await event;await saved.waitForURL('**/hls.html#*');await saved.waitForFunction(()=>!document.getElementById('start').disabled);
  assert.equal(await saved.locator('#save-title').inputValue(),'대용량 HLS 테스트');await saved.locator('#save-title').fill('긴 영상 저장 테스트');
  await saved.evaluate(async()=>{
    const root=await navigator.storage.getDirectory();globalThis.testFile=await root.getFileHandle('large-hls.ts',{create:true});globalThis.pickers=[];
    window.showSaveFilePicker=async options=>{globalThis.pickers.push(options.suggestedName);return globalThis.testFile;};
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>globalThis.testReport=text}});
    globalThis.blobDownloads=0;chrome.downloads.download=async()=>{globalThis.blobDownloads++;throw new Error('Large HLS must not use a Blob download');};
  });
  await originalSave(saved);
  await saved.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료')||document.getElementById('status').classList.contains('error'),null,{timeout:180000});
  assert.ok((await saved.locator('#status').textContent()).startsWith('저장 완료'),await saved.locator('#status').textContent());
  assert.equal(await saved.evaluate(async()=>(await globalThis.testFile.getFile()).size),total);assert.equal(received,count);
  assert.equal(await saved.evaluate(()=>globalThis.blobDownloads),0);assert.deepEqual(await saved.evaluate(()=>globalThis.pickers),['긴 영상 저장 테스트.ts']);
  console.log(`PASS: all ${count} segments saved through a real file writer, ${total} bytes (>512 MiB), one title-based picker, no Blob download`);
  const verified=await saved.evaluate(async({size,total})=>{
    const reader=(await globalThis.testFile.getFile()).stream().getReader();let offset=0;
    while(true){const {done,value}=await reader.read();if(done)break;
      for(let i=0;i<value.length;i++,offset++){
        const local=offset%size,segment=Math.floor(offset/size);
        const expected=local===1 ? segment%251+1 : local%188===0 ? 0x47 : 13;
        if(value[i]!==expected)throw new Error(`Unexpected byte at ${offset}`);
      }
    }
    reader.releaseLock();return offset===total;
  },{size,total});assert.equal(verified,true);
  console.log('PASS: every saved byte checked in order with bounded reads; image/jpeg labels preserve actual TS data');
  await saved.locator('#diagnostic').click();const report=JSON.parse(await saved.evaluate(()=>globalThis.testReport));
  assert.equal(report.saveMode,'hls-stream-to-file');assert.equal(report.errorCode,'');assert.equal(await saved.locator('#progress').getAttribute('value'),'100');
  await saved.screenshot({path:path.resolve('work/hls-v17-large-preview.png'),fullPage:true});
  await saved.close();await helper.waitForFunction(async()=>!(await chrome.declarativeNetRequest.getSessionRules()).length);assert.deepEqual(errors,[]);
  console.log('PASS: direct-save diagnostics, completion UI and cleanup');
})().catch(error=>{console.error(error);console.log({received,total});process.exitCode=1;}).finally(async()=>{
  await context?.close();await new Promise(resolve=>server.close(resolve));
  // This test owns the fresh profile, including its >512 MiB temporary file.
  // Verify the absolute target before recursively deleting that profile only.
  if(profile && path.dirname(path.resolve(profile))===path.resolve('work') && path.basename(profile).startsWith('hls-large-profile-'))await fs.rm(profile,{recursive:true,force:true});
});
