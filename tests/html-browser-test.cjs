const originalSave=require('./original-save.cjs');
const {launchExtensionContext}=require('./runtime.cjs');
const fs=require('node:fs/promises'), path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const extension=path.resolve(process.env.EXTENSION_DIR || 'extension');
const packet=Buffer.alloc(188*2000,13);for(let i=0;i<packet.length;i+=188)packet[i]=0x47;
const log=[];let slow=false;
const html='<html><script>window.RESPONSE_EXECUTED=true</script>Session required private-token</html>';
const server=http.createServer((req,res)=>{
  const route=req.url.split('?')[0];res.setHeader('Cache-Control','no-store');
  log.push({route,site:req.headers['sec-fetch-site'],referer:req.headers.referer,origin:req.headers.origin});
  if(route==='/source') {
    res.setHeader('Content-Type','text/html');res.setHeader('Set-Cookie','fixture=1; HttpOnly; SameSite=Strict; Path=/');
    res.end('<html><head><meta name="referrer" content="no-referrer"></head><script>fetch("/page.m3u8?token=private-token").then(r=>r.text());fetch("/public.m3u8").then(r=>r.text())</script></html>');return;
  }
  const publicResource=route.startsWith('/public');
  const pageContext=req.headers['sec-fetch-site']==='same-origin' && (req.headers.cookie||'').includes('fixture=1');
  res.setHeader('Content-Type','text/html');
  if(!publicResource && !pageContext){res.end(html);return;}
  if(route.endsWith('.m3u8')) {
    res.end(`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1,\n${publicResource?'public':'page'}.ts\n#EXT-X-ENDLIST\n`);return;
  }
  if(route.endsWith('.ts')) {
    if(slow && route==='/page.ts') {
      res.write(packet.subarray(0,18800));const timer=setTimeout(()=>res.end(packet.subarray(18800)),5000);
      res.on('close',()=>clearTimeout(timer));return;
    }
    res.end(packet);return;
  }
  res.end(html);
});
let context;
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/html-profile-')),{
    executablePath:require('./runtime.cjs').executablePath,headless:true,acceptDownloads:true,
    args:[]
  });context.setDefaultTimeout(15000);
  const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');
  const ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
  const errors=[];context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
  const source=await context.newPage();await source.goto(origin+'/source');
  const tab=await worker.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url===origin+'/source'),origin);
  const helper=await context.newPage();await helper.goto(ext+'/help.html');
  await helper.waitForFunction(async id=>(await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`]?.items.length>=2,tab.id);
  const items=await worker.evaluate(async id=>(await chrome.storage.session.get(`tab:${id}`))[`tab:${id}`].items,tab.id);
  for(const name of ['public','page']) {
    const item=items.find(i=>new URL(i.url).pathname===`/${name}.m3u8`);
    assert.equal(item.requestContext.observed,true);assert.equal(item.requestContext.referer,'');assert.equal(item.requestContext.origin,'');
    const event=context.waitForEvent('page');
    await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:item.id});
    const saved=await event;await saved.waitForURL('**/hls.html#*');
    await saved.waitForFunction(()=>!document.getElementById('start').disabled||document.getElementById('status').classList.contains('error'));
    assert.equal(await saved.locator('#start').isDisabled(),false,await saved.locator('#status').textContent());
    await saved.evaluate(()=>{
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{globalThis.testReport=text;}}});
      const download=chrome.downloads.download.bind(chrome.downloads);chrome.downloads.download=options=>download({...options,saveAs:false});
    });
    if(name==='page') await saved.evaluate(async()=>{
      const root=await navigator.storage.getDirectory();globalThis.testFile=await root.getFileHandle('page-hls.ts',{create:true});
      window.showSaveFilePicker=async()=>globalThis.testFile;
    });
    await saved.locator('#diagnostic').click();
    const report=JSON.parse(await saved.evaluate(()=>globalThis.testReport));
    assert.equal(report.version,JSON.parse(await fs.readFile(path.join(extension,'manifest.json'),'utf8')).version);
    assert.equal(report.routingContextCaptured,true);assert.equal(report.refererCaptured,false);assert.equal(report.originCaptured,false);
    assert.equal(report.requestMode,'original-page');
    const denied=await helper.evaluate(({jobId,url})=>chrome.runtime.sendMessage({type:'PAGE_TRANSFER',jobId,transferId:crypto.randomUUID(),action:'begin',url}),{jobId:saved.url().split('#')[1],url:item.url});
    assert.equal(denied.ok,false,'another extension tab cannot read through this job');
    if(name==='page') {
      await originalSave(saved);await saved.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료'));
      const actual=await saved.evaluate(async()=>Array.from(new Uint8Array(await (await globalThis.testFile.getFile()).arrayBuffer())));
      assert.ok(Buffer.from(actual).equals(packet));
    } else {
      const downloadEvent=saved.waitForEvent('download');await saved.locator('#save-method').evaluate(n=>n.open=true);await originalSave(saved,true);
      const download=await downloadEvent;const output=path.resolve(`work/${name}-transport.ts`);await download.saveAs(output);
      await saved.waitForFunction(()=>document.getElementById('status').textContent.startsWith('저장 완료'));
      assert.ok((await fs.readFile(output)).equals(packet));
    }
    assert.equal(await source.evaluate(()=>!!window.RESPONSE_EXECUTED),false);
    assert.equal(await saved.evaluate(()=>!!window.RESPONSE_EXECUTED),false);
    if(name==='page') await saved.screenshot({path:path.resolve('work/hls-v13-preview.png'),fullPage:true});
    console.log(name==='page'?'PASS: same-origin source transfer preserves cookie context and 376 KB segment':'PASS: local extension request is blocked; same-origin source transfer preserves the original media bytes');
    if(name==='page') {
      const routes=log.filter(r=>r.route==='/page.ts');assert.ok(routes.every(r=>r.site==='same-origin'));
      slow=true;
      await originalSave(saved);
      await helper.waitForFunction(async tabId=>{
        const results=await chrome.scripting.executeScript({target:{tabId},func:()=>[...(globalThis.__videoCatcherPageTransfers?.values()||[])].some(entry=>entry.pending?.length===18800 && entry.offset===18800)});
        return results[0].result;
      },tab.id);
      await saved.locator('#cancel').click();
      await saved.waitForFunction(()=>document.getElementById('status').textContent.includes('CANCELED'));
      await helper.waitForFunction(async tabId=>{
        const results=await chrome.scripting.executeScript({target:{tabId},func:()=>globalThis.__videoCatcherPageTransfers?.size||0});
        return results[0].result===0;
      },tab.id);
      const afterCancel=await saved.evaluate(async()=>Array.from(new Uint8Array(await (await globalThis.testFile.getFile()).arrayBuffer())));
      assert.ok(Buffer.from(afterCancel).equals(packet),'cancel preserves existing complete file');
      console.log('PASS: cancel closes original-page reader and does not save partial HLS');
      await originalSave(saved);
      await helper.waitForFunction(async tabId=>{
        const results=await chrome.scripting.executeScript({target:{tabId},func:()=>[...(globalThis.__videoCatcherPageTransfers?.values()||[])].some(entry=>entry.pending?.length===18800)});
        return results[0].result;
      },tab.id);
      await saved.close();
      await helper.waitForFunction(async tabId=>{
        const results=await chrome.scripting.executeScript({target:{tabId},func:()=>globalThis.__videoCatcherPageTransfers?.size||0});
        return results[0].result===0;
      },tab.id);
      console.log('PASS: closing the save tab cancels a pending original-page reader');
      slow=false;
    }
    if(!saved.isClosed()) await saved.close();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS: no injected HTML executes; save-job isolation and page JavaScript checks pass');
})().catch(error=>{console.error(error);console.log(JSON.stringify(log));process.exitCode=1;}).finally(async()=>{await context?.close();await new Promise(resolve=>server.close(resolve));});
