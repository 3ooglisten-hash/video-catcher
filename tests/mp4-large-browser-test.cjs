const {launchExtensionContext}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
let context,profile,count,bytes,requests=0;
const server=http.createServer((req,res)=>{
 res.setHeader('Cache-Control','no-store');
 if(req.url==='/source'){res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Large synthetic HLS</title><script>fetch("/large.m3u8").then(r=>r.text()).then(()=>window.__fixtureReady=true)</script>');return;}
 if(req.url==='/large.m3u8'){res.setHeader('Content-Type','application/vnd.apple.mpegurl');res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n'+Array.from({length:count},(_,i)=>`#EXT-X-DISCONTINUITY\n#EXTINF:2,\n/part-${i}.ts\n`).join('')+'#EXT-X-ENDLIST\n');return;}
 if(/^\/part-\d+\.ts$/.test(req.url)){requests++;res.setHeader('Content-Type','video/mp2t');res.end(bytes);return;}
 res.writeHead(404);res.end();
});
(async()=>{
 bytes=await fs.readFile('tests/fixtures/mp4/large/part-000.ts');count=Math.ceil(550*1024*1024/(bytes.length*.8));assert.ok(count<10000);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 profile=await fs.mkdtemp(path.resolve('work/mp4-large-profile-'));context=await launchExtensionContext(profile,{headless:true});context.setDefaultTimeout(30000);
 const worker=context.serviceWorkers()[0],ext=worker.url().slice(0,worker.url().lastIndexOf('/'));const source=await context.newPage();await source.goto(origin+'/source');await source.waitForFunction(()=>window.__fixtureReady===true);
 const tab=await worker.evaluate(async url=>(await chrome.tabs.query({})).find(t=>t.url===url),origin+'/source');
 const helper=await context.newPage();await helper.goto(ext+'/help.html');await helper.waitForFunction(async id=>(await chrome.storage.session.get('tab:'+id))['tab:'+id]?.items.length,tab.id);
 const item=await helper.evaluate(async id=>(await chrome.storage.session.get('tab:'+id))['tab:'+id].items[0],tab.id);
 const event=context.waitForEvent('page');await helper.evaluate(({tabId,id})=>chrome.runtime.sendMessage({type:'OPEN_HLS',tabId,id}),{tabId:tab.id,id:item.id});const p=await event;await p.waitForURL('**/hls.html#*');await p.waitForFunction(()=>!document.getElementById('start').disabled);
 await p.evaluate(async()=>{
  const root=await navigator.storage.getDirectory();window.testFile=await root.getFileHandle('large.mp4',{create:true});window.maxWrite=0;window.writeCount=0;
  window.showSaveFilePicker=async()=>({name:'large.mp4',getFile:()=>testFile.getFile(),async createWritable(){const w=await testFile.createWritable();return {async write(c){maxWrite=Math.max(maxWrite,c.data.length);writeCount++;await w.write(c);},close:()=>w.close(),abort:()=>w.abort()};}});
  chrome.downloads.download=async()=>{throw Error('Large direct save must not download a whole-file Blob');};
  for(const n of ['VideoEncoder','AudioEncoder','VideoDecoder','AudioDecoder'])window[n]=class{constructor(){throw Error('No codec APIs');}static isConfigSupported(){throw Error('No codec APIs');}};
 });
 await p.locator('#start').click();await p.waitForFunction(()=>['complete','error'].includes(document.getElementById('task-state').dataset.state),null,{timeout:240000});
 assert.equal(await p.locator('#task-state').getAttribute('data-state'),'complete',await p.locator('#status').textContent());
 const actual=await p.evaluate(async()=>{const f=await testFile.getFile();return {size:f.size,header:Array.from(new Uint8Array(await f.slice(0,16).arrayBuffer())),maxWrite,writeCount};});
 assert.ok(actual.size>512*1024*1024);assert.ok(Buffer.from(actual.header).includes(Buffer.from('ftyp')));assert.equal(requests,count);assert.ok(actual.maxWrite<=1024*1024);assert.equal(await p.locator('#progress').getAttribute('value'),'100');
 await fs.writeFile('work/mp4-large-results.json',JSON.stringify({browser:context.browser().version(),segments:count,networkBytes:bytes.length*count,...actual},null,2));
 console.log(`PASS: native MP4 direct save ${actual.size} bytes (>512 MiB), ${count} timestamp-reset segments, ${actual.writeCount} bounded writes, no Blob download or codec API`);
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{
 await context?.close();server.closeAllConnections();await new Promise(r=>server.close(r));
 if(profile&&path.dirname(path.resolve(profile))===path.resolve('work')&&path.basename(profile).startsWith('mp4-large-profile-'))await fs.rm(profile,{recursive:true,force:true});
});
