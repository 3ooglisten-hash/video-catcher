const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const {launchExtensionContext} = require('./runtime.cjs');
const server = http.createServer((req,res) => {
  res.setHeader('content-type','text/html');
  res.end('<title>Fast save fixture</title><video muted></video>');
});
const mismatch = process.argv.includes('--mismatch');
let context;
(async () => {
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  await fs.mkdir('work',{recursive:true});
  context = await launchExtensionContext(await fs.mkdtemp(path.resolve('work/fast-profile-')),{headless:true,acceptDownloads:true});
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:' + server.address().port);
  const segments = [];
  for (const name of ['init.mp4','part-000.m4s','part-001.m4s','part-002.m4s'])
    segments.push((await fs.readFile(path.join('tests/fixtures/mp4/fmp4',name))).toString('base64'));
  await page.evaluate(async segments => {
    const video = document.querySelector('video'), ms = new MediaSource();
    video.src = URL.createObjectURL(ms);
    await new Promise(resolve => ms.addEventListener('sourceopen',resolve,{once:true}));
    const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.64000d, mp4a.40.2"');
    const append = () => new Promise(resolve => {
      sb.addEventListener('updateend',resolve,{once:true});
      sb.appendBuffer(Uint8Array.from(atob(segments.shift()),c=>c.charCodeAt(0)));
    });
    await append(); await append(); ms.duration=6.02;
    video.addEventListener('seeking',async () => {
      if (!segments.length || sb.updating) return;
      await append();
      if (!segments.length) ms.endOfStream();
    });
  },segments);
  if (mismatch) await page.evaluate(() => {
    // Simulate a player that reports one second beyond the encoded tracks.
    const video = document.querySelector('video');
    const buffered = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'buffered').get;
    Object.defineProperties(video,{
      duration:{get:()=>7.02},
      buffered:{get(){
        const ranges = buffered.call(video);
        return {length:ranges.length,start:i=>ranges.start(i),end:i=>ranges.end(i)+(ranges.end(i)>5?1:0)};
      }}
    });
  });
  const worker=context.serviceWorkers()[0], ext=worker.url().replace(/background\.js$/,'');
  const jobs = () => context.pages().filter(p=>p.url().startsWith(ext+'fast-mse.html#'));
  // A user upgrading from v1.23.4 can still have the old preference.
  await worker.evaluate(key=>chrome.storage.local.set({[key]:true}),'fast-on-play:'+new URL(page.url()).origin);
  await page.locator('video').evaluate(v=>v.play());
  await page.waitForTimeout(500);
  assert.equal(jobs().length,0);
  assert.equal(await page.locator('video').evaluate(v=>v.paused),false);
  const tabId=await worker.evaluate(async url=>(await chrome.tabs.query({})).find(t=>t.url===url).id,page.url());
  const popup=await context.newPage();
  await popup.route(ext+'popup.js',route=>route.fulfill({contentType:'text/javascript',body:''}));
  await popup.goto(ext+'popup.html');
  await popup.evaluate(async id=>{
    const {MsePanel}=await import('./popup/mse-panel.mjs');
    await new MsePanel({tab:{id},setStatus(){}}).update(true);
  },tabId);
  const downloadPromise=page.waitForEvent('download',{timeout:20000});
  await popup.getByRole('button',{name:'전체 MP4 다운로드'}).click();
  if (mismatch) {
    const job = jobs()[0] || await context.waitForEvent('page');
    await job.locator('#recover').waitFor({timeout:12000});
    assert.match(await job.locator('#status').innerText(),/영상 -.*음성 -/);
    assert.equal(await job.locator('body').getAttribute('data-state'),'review');
    await job.locator('#recover').click();
  }
  const download=await downloadPromise.catch(async error=>{
    const messages=await Promise.all(jobs().map(p=>p.locator('#status').innerText()));
    throw Error(messages.join(' · ') || error.message,{cause:error});
  });
  assert.equal(await download.failure(),null);
  assert.equal(download.suggestedFilename().startsWith('수집본_'),mismatch);
  assert.equal(await page.locator('video').evaluate(v=>v.paused),true);
  await page.locator('video').evaluate(v=>v.play());
  await page.waitForTimeout(500);
  assert.equal(jobs().length,1,'resuming playback must not start an automatic save');
  const {Input, BufferSource, MP4}=await import('../extension/vendor/mediabunny-1.61.5.mjs');
  const input=new Input({source:new BufferSource(await fs.readFile(await download.path())),formats:[MP4]});
  try {
    assert.ok(await input.getPrimaryVideoTrack()); assert.ok(await input.getPrimaryAudioTrack());
    assert.ok(Math.abs(await input.computeDuration()-6)<0.2);
  } finally {input.dispose();}
  console.log('PASS: paused incremental player downloads full six-second MP4 with both tracks');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await context?.close();server.close();});
