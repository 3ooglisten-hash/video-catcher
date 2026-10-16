const {launchExtensionContext,executablePath}=require('./runtime.cjs');
const originalSave=require('./original-save.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),{spawnSync}=require('node:child_process');
const webm=Buffer.from([0x1a,0x45,0xdf,0xa3,0x01,0x02,0x03,0x04,0x05]);
const ts=Buffer.alloc(188*10,0x22);for(let i=0;i<ts.length;i+=188)ts[i]=0x47;
let context;const requests=[];
const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://fixture');const route=url.pathname;
  requests.push({route,cookie:!!req.headers.cookie,referer:req.headers.referer||''});
  if(route==='/source'){res.writeHead(200,{'Content-Type':'text/html','Set-Cookie':'fixture_auth=controlled; Secure; SameSite=Lax; Path=/'});res.end('<!doctype html><title>Fixture</title>');return;}
  if(route==='/direct.webm'){res.writeHead(200,{'Content-Type':'video/webm','Content-Length':webm.length});res.end(webm);return;}
  if(route==='/archive.m3u8'){res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl'});res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1.5,\n/one.ts?fixture_token=private\n#EXT-X-DISCONTINUITY\n#EXTINF:1.5,\n/two.ts?fixture_token=private\n#EXT-X-ENDLIST\n');return;}
  if(route==='/one.ts'||route==='/two.ts'){res.writeHead(200,{'Content-Type':'video/mp2t','Content-Length':ts.length});res.end(ts);return;}
  res.writeHead(404);res.end();
});
async function task(helper,extension,kind,url){
  const jobId=crypto.randomUUID(),page=await context.newPage(),pageURL=`${extension}/${kind}.html#${jobId}`;
  await page.goto(pageURL);
  const tab=await helper.evaluate(async url=>(await chrome.tabs.query({})).find(tab=>tab.url===url),pageURL);assert.ok(tab?.id);
  const job={kind,url,mime:kind==='hls'?'application/vnd.apple.mpegurl':'video/webm',title:'Synthetic fixture',allowedOrigins:[new URL(url).origin],httpAllowed:false,networkAcknowledged:false,version:await helper.evaluate(()=>chrome.runtime.getManifest().version),created:Date.now()};
  await helper.evaluate(async({jobId,job,tabId})=>chrome.storage.session.set({['job:'+jobId]:job,['job-tab:'+tabId]:jobId}),{jobId,job,tabId:tab.id});
  await page.reload();await page.locator('#privacy-gate').waitFor({state:'visible'});
  await page.locator('#privacy-ack').check();await page.locator('#privacy-continue').click();
  return page;
}
async function installWriter(page){
  await page.evaluate(()=>{
    window.savedChunks=[];window.showSaveFilePicker=async options=>({name:options.suggestedName,createWritable:async()=>({async write(bytes){savedChunks.push(Array.from(bytes));},async close(){},async abort(){savedChunks.length=0;}})});
  });
}
(async()=>{
  await fs.mkdir('work',{recursive:true});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;process.env.TEST_HTTP_FIXTURE_PORT=String(port);const origin=`https://fixture.example.com:${port}`;
  context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/security-save-profile-')),{executablePath,headless:true});context.setDefaultTimeout(20000);
  const errors=[];context.on('page',page=>page.on('pageerror',error=>errors.push(error.message)));
  const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker'),extension=worker.url().slice(0,worker.url().lastIndexOf('/'));
  const helper=await context.newPage();await helper.goto(extension+'/help.html');
  const source=await context.newPage();await source.goto(origin+'/source');

  const file=await task(helper,extension,'file',origin+'/direct.webm?fixture_token=private');await installWriter(file);
  await file.locator('#start').click();await file.waitForFunction(()=>document.getElementById('task-state').dataset.state==='complete'||document.getElementById('task-state').dataset.state==='error');
  assert.equal(await file.locator('#task-state').getAttribute('data-state'),'complete',await file.locator('#status').textContent());
  assert.deepEqual(Buffer.from(await file.evaluate(()=>savedChunks.flat())),webm);
  const direct=requests.find(request=>request.route==='/direct.webm');assert.ok(direct);assert.equal(direct.cookie,false,'direct fetch omits the fixture login cookie');
  console.log('PASS: Chrome 155 HTTPS direct-file save preserves exact bytes and omits the controlled cookie');

  const hls=await task(helper,extension,'hls',origin+'/archive.m3u8?fixture_token=private');
  await hls.waitForFunction(()=>document.getElementById('task-state').dataset.state==='ready'||document.getElementById('task-state').dataset.state==='error');
  assert.equal(await hls.locator('#task-state').getAttribute('data-state'),'ready',await hls.locator('#status').textContent());
  assert.match(await hls.locator('#original-label').textContent(),/HLS ZIP/);await installWriter(hls);
  await originalSave(hls);
  await hls.waitForFunction(()=>document.getElementById('task-state').dataset.state==='complete'||document.getElementById('task-state').dataset.state==='error');
  assert.equal(await hls.locator('#task-state').getAttribute('data-state'),'complete',await hls.locator('#status').textContent());
  const zip=Buffer.from(await hls.evaluate(()=>savedChunks.flat()));await fs.writeFile('work/security-fixture.zip',zip);
  const check=spawnSync(process.env.PYTHON_EXECUTABLE||'python',['-c',"import sys,zipfile,io\nz=zipfile.ZipFile(io.BytesIO(open(sys.argv[1],'rb').read()));assert z.testzip() is None\np=z.read('playlist.m3u8').decode();assert '#EXT-X-DISCONTINUITY' in p and 'http' not in p and 'fixture_token' not in p\nassert z.read('media/segment-00001.ts')==z.read('media/segment-00002.ts')\nassert all(n in z.namelist() for n in ['README.txt','playlist.m3u8','media/segment-00001.ts','media/segment-00002.ts'])" ,'work/security-fixture.zip'],{encoding:'utf8'});
  assert.equal(check.status,0,check.stderr||check.error?.message);
  assert.equal(requests.filter(request=>request.route.endsWith('.ts')).length,2);
  assert.ok(!JSON.stringify(requests.map(({route})=>route)).includes('fixture_token'));
  assert.deepEqual(errors,[]);
  console.log('PASS: Chrome 155 HLS ZIP save has valid CRC, exact TS bytes, discontinuity, and no remote URL/token metadata');
  await helper.close();await source.close();await file.close();await hls.close();
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await context?.close();await new Promise(resolve=>server.close(resolve));delete process.env.TEST_HTTP_FIXTURE_PORT;});
