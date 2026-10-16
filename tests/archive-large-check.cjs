const {launchExtensionContext}=require('./runtime.cjs');
const startSave=require('./start-save.cjs');
const {spawnSync}=require('node:child_process');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const extension=path.resolve(process.env.EXTENSION_DIR || 'extension'),count=267,size=188*11360,total=count*size;
const packet=Buffer.alloc(size,13);for(let i=0;i<size;i+=188)packet[i]=0x47;
const playlist='#EXTM3U\n#EXT-X-TARGETDURATION:2\n'+Array.from({length:count},(_,i)=>`${i===133?'#EXT-X-DISCONTINUITY\n':''}#EXTINF:1,\npart-${i}.jpg\n`).join('')+'#EXT-X-ENDLIST\n';
let context,profile,received=0;
const server=http.createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store');
  if(req.url==='/source') {res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><title>영상 테스트</title><h1>대용량 HLS 테스트</h1><script>fetch("/large.m3u8")</script>');return;}
  if(req.url==='/large.m3u8'){res.setHeader('Content-Type','application/vnd.apple.mpegurl');res.end(playlist);return;}
  const match=req.url.match(/^\/part-(\d+)\.jpg$/);
  if(match){const bytes=Buffer.from(packet);bytes[1]=Number(match[1])%251+1;res.setHeader('Content-Type','image/jpeg');res.setHeader('Content-Length',bytes.length);res.end(bytes);received++;return;}
  res.writeHead(404);res.end();
});
(async()=>{
  assert.ok(251*size<512*1024*1024 && 252*size>512*1024*1024,'old limit reproduces at segment 252');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
  profile=await fs.mkdtemp(path.resolve('work/archive-large-profile-'));
  context=await launchExtensionContext(profile,{executablePath:require('./runtime.cjs').executablePath,headless:true,
    args:[]});context.setDefaultTimeout(30000);
  const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');const ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
  const errors=[];context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
  const source=await context.newPage();await source.goto(origin+'/source');
  const tab=await worker.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url===origin+'/source'),origin);
  const helper=await context.newPage();await helper.goto(ext+'/help.html');
  await helper.waitForFunction(async id=>(await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`]?.items.some(i=>i.kind==='hls'),tab.id);
  const item=await worker.evaluate(async id=>(await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`].items.find(i=>i.kind==='hls'),tab.id);
  const event=context.waitForEvent('page');await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:item.id});
  const saved=await event;await saved.waitForURL('**/hls.html#*');await saved.waitForFunction(()=>!document.getElementById('start').disabled);
  assert.equal(await saved.locator('#save-title').inputValue(),'대용량 HLS 테스트');await saved.locator('#save-title').fill('긴 영상 저장 테스트');
  await saved.evaluate(async()=>{
    const root=await navigator.storage.getDirectory();globalThis.testFile=await root.getFileHandle('large-hls.zip',{create:true});globalThis.pickers=[];
    window.showSaveFilePicker=async options=>{globalThis.pickers.push(options.suggestedName);return globalThis.testFile;};
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>globalThis.testReport=text}});
    globalThis.blobDownloads=0;chrome.downloads.download=async()=>{globalThis.blobDownloads++;throw new Error('Large HLS must not use a Blob download');};
  });
  await startSave(saved);
  await saved.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료')||document.getElementById('status').classList.contains('error'),null,{timeout:180000});
  assert.ok((await saved.locator('#status').textContent()).startsWith('저장 완료'),await saved.locator('#status').textContent());
  assert.ok(await saved.evaluate(async()=>(await globalThis.testFile.getFile()).size)>total);assert.equal(received,count);
  assert.equal(await saved.evaluate(()=>globalThis.blobDownloads),0);assert.deepEqual(await saved.evaluate(()=>globalThis.pickers),['긴 영상 저장 테스트.zip']);
  console.log(`PASS: all ${count} segments saved through a real file writer, ${total} bytes (>512 MiB), one title-based picker, no Blob download`);
  const output=path.resolve('work/large-archive-validation.zip'),writer=await fs.open(output,'w');
  try {const length=await saved.evaluate(async()=>(await testFile.getFile()).size);
    // Bounded transfer from OPFS: base64 chunks avoid retaining the whole ZIP.
    for(let offset=0;offset<length;offset+=1024*1024){const b=await saved.evaluate(async offset=>{const blob=(await testFile.getFile()).slice(offset,offset+1024*1024);return new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=()=>reject(r.error);r.readAsDataURL(blob);});},offset);await writer.write(Buffer.from(b,'base64'));}
  } finally {await writer.close();}
  const check=spawnSync(process.env.PYTHON_EXECUTABLE||'python',['tests/check-large-archive.py',output],{encoding:'utf8'});assert.equal(check.status,0,check.stderr||check.error?.message);console.log(check.stdout.trim());
  console.log('PASS: ZIP64 extraction and CRC verify every byte of all 267 archived segments above 512 MiB');
  await saved.locator('#diagnostic').click();const report=JSON.parse(await saved.evaluate(()=>globalThis.testReport));
  assert.equal(report.saveMode,'hls-archive-to-file');assert.equal(report.errorCode,'');assert.equal(await saved.locator('#progress').getAttribute('value'),'100');
  await saved.screenshot({path:path.resolve('work/archive-large-preview.png'),fullPage:true});
  await saved.close();await helper.waitForFunction(async()=>!(await chrome.declarativeNetRequest.getSessionRules()).length);assert.deepEqual(errors,[]);
  console.log('PASS: direct-save diagnostics, completion UI and cleanup');
})().catch(error=>{console.error(error);console.log({received,total});process.exitCode=1;}).finally(async()=>{
  await context?.close();await new Promise(resolve=>server.close(resolve));
  // This test owns the fresh profile, including its >512 MiB temporary file.
  // Verify the absolute target before recursively deleting that profile only.
  if(profile && path.dirname(path.resolve(profile))===path.resolve('work') && path.basename(profile).startsWith('archive-large-profile-'))await fs.rm(profile,{recursive:true,force:true});
});
