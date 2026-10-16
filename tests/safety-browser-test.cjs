const {launchExtensionContext,executablePath}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
let context;
const server=http.createServer((req,res)=>{
  if(req.url==='/split') {res.writeHead(200,{'Content-Type':'application/octet-stream','Transfer-Encoding':'chunked'});res.write('<ht');setTimeout(()=>res.end('ml><body>Login required</body></html>'),120);return;}
  if(req.url==='/short206') {res.writeHead(206,{'Content-Type':'video/mp4','Content-Range':'bytes 0-99/100','Transfer-Encoding':'chunked'});res.end('abc');return;}
  res.end('<!doctype html><title>Safety fixture</title>');
});
(async()=>{
  await fs.mkdir('work',{recursive:true});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
  const extension=path.resolve(process.env.EXTENSION_DIR || 'extension');
  context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/safety-profile-')),{executablePath,headless:true,args:[]});
  const worker=context.serviceWorkers()[0] || await context.waitForEvent('serviceworker'),ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
  for(const [route,code] of [['split','NOT_VIDEO'],['short206','SIZE_MISMATCH']]) {
    const id=await worker.evaluate(async({url})=>{const id=crypto.randomUUID();await chrome.storage.session.set({[`job:${id}`]:{kind:'file',url,title:'Safety test',created:Date.now()}});return id;},{url:origin+'/'+route});
    const page=await context.newPage();await page.goto(ext+'/file.html#'+id);await page.waitForFunction(()=>!document.getElementById('start').disabled);
    await page.evaluate(async()=>{const root=await navigator.storage.getDirectory();window.testFile=await root.getFileHandle('existing.bin',{create:true});const sink=await window.testFile.createWritable();await sink.write('existing-original');await sink.close();window.showSaveFilePicker=async()=>window.testFile;});
    await page.locator('#start').click();await page.waitForFunction(()=>document.getElementById('status').classList.contains('error') || document.getElementById('status').textContent.startsWith('저장 완료'));
    const status=await page.locator('#status').textContent(),content=await page.evaluate(async()=>await (await window.testFile.getFile()).text());
    assert.ok(status.includes('LOCAL_NETWORK_BLOCKED'),status);assert.equal(content,'existing-original');console.log('PASS: '+route+' is blocked as a local-network target and existing real file is preserved');
    await page.evaluate(async name=>{const root=await navigator.storage.getDirectory();window.freshFile=await root.getFileHandle(name,{create:true});window.showSaveFilePicker=async()=>window.freshFile;},'new-'+route+'.bin');
    await page.locator('#start').click();await page.waitForFunction(()=>!document.getElementById('start').disabled && document.getElementById('status').classList.contains('error'));
    assert.equal(await page.evaluate(async()=>(await window.freshFile.getFile()).size),0);console.log('PASS: '+route+' leaves a newly created target empty without claiming completion');
    await page.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await context?.close();await new Promise(resolve=>server.close(resolve));});
