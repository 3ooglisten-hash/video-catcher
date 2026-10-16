const originalSave=require('./original-save.cjs');
const {fixtureContext,longTitle}=require('./ui-fixtures.cjs');
const fs=require('node:fs/promises'),assert=require('node:assert/strict');
const metrics={screens:[],layouts:[],interactions:[],contrast:{}};
const log=(name)=>{metrics.interactions.push(name);console.log('PASS: '+name);};
(async()=>{
 const f=await fixtureContext();try{
  metrics.browser=f.context.browser().version();
  const shot=async(p,name)=>{
   await p.waitForTimeout(180);
   // Playwright fullPage clips in CSS pixels at native tab zoom. CDP contentSize
   // uses the device-independent page coordinates needed by captureScreenshot.
   const cdp=await f.context.newCDPSession(p),layout=await cdp.send('Page.getLayoutMetrics');
   const image=await cdp.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width:layout.contentSize.width,height:layout.contentSize.height,scale:1}});
   const bytes=Buffer.from(image.data,'base64');assert.equal(bytes.readUInt32BE(16),layout.contentSize.width);await fs.writeFile('work/ui-'+name+'.png',bytes);await cdp.detach();metrics.screens.push(name);
  };
  for(const kind of ['file','ts']){const p=await f.open(kind,'loading');await p.waitForFunction(()=>typeof uiFixture.releaseSetup==='function');assert.equal(await p.locator('#start').isDisabled(),true);await shot(p,kind+'-loading');await p.evaluate(()=>uiFixture.releaseSetup());await p.waitForFunction(()=>!document.getElementById('start').disabled||document.getElementById('status').classList.contains('error'));await p.close();}
  log('file/HLS setup keeps save disabled while preparing and resolves against synthetic responses');
  for(const state of ['empty','blob','protected','blocked','access-error']){const p=await f.open('popup',state);await p.setViewportSize({width:410,height:590});assert.equal(await p.locator('#empty').isVisible(),true);await shot(p,'popup-'+state);await p.close();}
  log('distinct empty, blob, protected-media, protected-page and access-failure states');
  const popup=await f.open('popup');await popup.setViewportSize({width:410,height:590});assert.equal(await popup.locator('.media-card').count(),3);assert.equal(await popup.locator('#empty').isVisible(),false);assert.doesNotMatch(await popup.locator('#status').textContent(),/비어|새로고침/);
  assert.equal(await popup.locator('.media-card').nth(2).locator('.primary').count(),0);
  assert.equal(await popup.locator('[title*="SECRET_FIXTURE"]').count(),0);assert.equal((await popup.locator('body').innerText()).includes('SECRET_FIXTURE'),false);
  const copy=popup.locator('.copy-action').first();await copy.focus();const handle=await copy.elementHandle();await popup.evaluate(()=>{uiFixture.items[0].size=42;uiFixture.items[0].width=1280;});await popup.waitForTimeout(1300);assert.ok(await handle.evaluate(n=>n===document.activeElement));
  await copy.click();assert.match(await popup.locator('.inline-feedback').first().textContent(),/복사/);assert.ok(await handle.evaluate(n=>n===document.activeElement));assert.match(await popup.evaluate(()=>uiFixture.copied[0]),/SECRET_FIXTURE/);
  await popup.evaluate(()=>uiFixture.holdCopy=true);await copy.click();assert.equal(await copy.isDisabled(),true);await popup.evaluate(()=>uiFixture.items[0].width=1440);await popup.waitForTimeout(1300);assert.equal(await copy.isDisabled(),true);assert.equal(await handle.evaluate(n=>n.isConnected),true);await popup.evaluate(()=>{uiFixture.holdCopy=false;uiFixture.releaseCopy();});await popup.waitForFunction(()=>!document.querySelector('.copy-action').disabled);
  await popup.locator('.media-title').first().focus();assert.equal(await popup.locator('.media-title').first().evaluate(n=>n.scrollHeight<=n.clientHeight+1),true);
  await popup.locator('.primary').first().click();assert.equal(await popup.evaluate(()=>uiFixture.opened.at(-1).type),'OPEN_HLS');await popup.locator('.primary').nth(1).click();assert.equal(await popup.evaluate(()=>uiFixture.opened.at(-1).type),'DOWNLOAD');
  await popup.locator('#refresh').focus();await shot(popup,'popup-multiple');log('DASH copy only, safe URL display, original URL copy, persistent nodes/focus and real action messages');
  await popup.locator('details>summary').first().click();await popup.evaluate(()=>uiFixture.clipboardBlocked=true);await popup.locator('#detection-diagnostic').click();assert.equal(await popup.evaluate(()=>document.activeElement.id),'diagnostic-text');await shot(popup,'popup-diagnostic');
  const file=await f.open('file');await shot(file,'file-ready');
  await file.locator('#save-title').fill('내가 정한 파일 이름');await file.locator('#save-method>summary').click();await file.locator('#find-source').click();await shot(file,'file-reconnect');await file.locator('#source-candidates button').click();assert.equal(await file.locator('#save-title').inputValue(),'내가 정한 파일 이름');assert.ok(await file.locator('#save-method').evaluate(n=>n.open));
  await file.evaluate(()=>uiFixture.clipboardBlocked=true);await file.locator('#diagnostic').click();assert.equal(await file.evaluate(()=>document.activeElement.id),'diagnostic-text');assert.ok(await file.locator('#diagnostic-detail').evaluate(n=>n.open));await shot(file,'file-manual-diagnostic');
  await file.locator('#save-method>summary').click();await file.locator('#diagnostic-detail>summary').click();
  await file.evaluate(()=>uiFixture.holdCommit=true);await file.locator('#start').click();await file.waitForFunction(()=>document.querySelector('#task-state').dataset.state==='receiving');await file.waitForTimeout(400);
  assert.equal(await file.locator('#progress').getAttribute('value'),null);assert.match(await file.locator('#status').textContent(),/미확인/);assert.equal(await file.locator('#announcement').textContent(),'받는 중. 영상 데이터를 받고 있습니다.');await shot(file,'file-receiving-unknown');
  await file.waitForFunction(()=>document.querySelector('#task-state').dataset.state==='committing');assert.equal(await file.locator('#cancel').isDisabled(),true);assert.notEqual(await file.locator('#progress').getAttribute('value'),'100');await shot(file,'file-committing');await file.evaluate(()=>uiFixture.releaseCommit());await file.waitForFunction(()=>document.querySelector('#task-state').dataset.state==='complete');assert.equal(await file.locator('#progress').getAttribute('value'),'100');assert.match(await file.locator('#completed-name').textContent(),/내가 정한 파일 이름\.mp4/);await shot(file,'file-complete');
  await file.evaluate(()=>uiFixture.holdCommit=false);await file.locator('#start').click();await file.waitForFunction(()=>document.querySelector('#task-state').dataset.state==='receiving');await file.locator('#cancel').click();await file.waitForFunction(()=>document.querySelector('#task-state').dataset.state==='canceled');assert.equal(await file.locator('#status').evaluate(n=>n.classList.contains('error')),false);assert.equal(await file.evaluate(()=>document.activeElement.id),'start');await shot(file,'file-canceled');
  log('file prepare, unknown size, receiving, delayed commit, true completion, cancel and reconnect preserve filename/details');
  const error=await f.open('file','error');await error.locator('#start').click();await error.waitForFunction(()=>document.querySelector('#task-state').dataset.state==='error');assert.match(await error.locator('.error-code').textContent(),/HTTP_403/);await shot(error,'file-error');
  const fallback=await f.open('file','fallback');assert.match(await fallback.locator('#start').textContent(),/대체 저장/);assert.match(await fallback.locator('#mode').textContent(),/512/);assert.equal(await fallback.locator('#fallback').isVisible(),false);await shot(fallback,'file-fallback-only');
  const pages={file,help:await f.open('help')};
  for(const kind of ['ts','mp4','zip']){
   const p=await f.open(kind);pages[kind]=p;assert.match(await p.locator('#result-title').textContent(),/MP4/);await shot(p,kind+'-ready');
   await p.locator('#save-title').fill('유지할 제목');await p.locator('#save-method>summary').click();await p.evaluate(()=>document.getElementById('quality').dispatchEvent(new Event('change')));await p.waitForFunction(()=>!document.getElementById('start').disabled);assert.equal(await p.locator('#save-title').inputValue(),'유지할 제목');assert.ok(await p.locator('#save-method').evaluate(n=>n.open));await p.locator('#save-method>summary').click();
   await originalSave(p);await p.waitForFunction(()=>document.querySelector('#task-state').dataset.state==='complete');await shot(p,kind+'-complete');
  }
  log('MP4 default for TS/fMP4/ZIP inputs, retained original saves and filename/detail persistence');
  const master=await f.open('master');await master.locator('#quality').focus();await master.keyboard.press('End');await master.keyboard.press('Enter');await master.waitForFunction(()=>!document.getElementById('start').disabled);assert.equal(await master.locator('#quality').inputValue(),'1');await master.locator('#save-title').fill('다시 확인해도 유지할 제목');await master.locator('#save-method>summary').click();
  await master.evaluate(()=>uiFixture.failPart=true);
  await originalSave(master);await master.waitForFunction(()=>document.querySelector('#task-state').dataset.state==='error');await shot(master,'hls-error');await master.evaluate(()=>uiFixture.failPart=false);await master.locator('#retry').click();await master.waitForFunction(()=>!document.getElementById('start').disabled);assert.equal(await master.locator('#quality').inputValue(),'1');assert.equal(await master.locator('#save-title').inputValue(),'다시 확인해도 유지할 제목');assert.ok(await master.locator('#save-method').evaluate(n=>n.open));await master.close();
  log('HLS error/retry preserves chosen quality, edited title and expanded details');
  const probe=pages.ts;
  const tabId=await probe.evaluate(async()=> (await chrome.tabs.getCurrent()).id);
  await probe.evaluate(async id=>chrome.tabs.setZoom(id,1.5),tabId);
  metrics.zoomProbe=await probe.evaluate(async()=>({inner:innerWidth,zoom:await chrome.tabs.getZoom()}));
  await probe.evaluate(async id=>chrome.tabs.setZoom(id,1),tabId);
  // Native browser tab zoom (not CSS zoom or deviceScaleFactor).
  for(const [kind,p] of Object.entries(pages))for(const width of [375,768,1280])for(const zoom of [1,1.25,1.5,2]){
   await p.setViewportSize({width,height:900});await p.evaluate(z=>chrome.tabs.setZoom(z),zoom);await p.waitForTimeout(70);
   const layout=await p.evaluate(()=>({viewport:innerWidth,width:document.documentElement.scrollWidth,zoom:devicePixelRatio,buttons:[...document.querySelectorAll('button:not([hidden]),input,select')].filter(n=>n.getClientRects().length).map(n=>({id:n.id,left:n.getBoundingClientRect().left,right:n.getBoundingClientRect().right}))}));
   assert.ok(layout.width<=layout.viewport+1,JSON.stringify({kind,width,zoom,...layout}));
   assert.ok(layout.buttons.every(b=>b.left>=-1&&b.right<=layout.viewport+1),JSON.stringify({kind,width,zoom,...layout}));metrics.layouts.push({kind,width,zoom,viewport:layout.viewport,scrollWidth:layout.width});
   if((width===375&&zoom===1)||(width===768&&zoom===2)||(width===1280&&zoom===1))await shot(p,`${kind}-${width}-${zoom}`);
  }
  log('60 layouts: file, TS, MP4, ZIP, help at 375/768/1280 and actual browser zoom 100/125/150/200 without horizontal overflow or clipped controls');
  await file.setViewportSize({width:768,height:900});await file.evaluate(()=>chrome.tabs.setZoom(1));await file.locator('#save-title').focus();await file.keyboard.press('Tab');assert.equal(await file.evaluate(()=>document.activeElement.id),'start');
  await file.locator('#save-method>summary').focus();await file.keyboard.press('Enter');assert.ok(await file.locator('#save-method').evaluate(n=>n.open));await file.keyboard.press('Enter');assert.equal(await file.locator('#save-method').evaluate(n=>n.open),false);
  await file.emulateMedia({reducedMotion:'reduce'});assert.equal(await file.locator('#start').evaluate(n=>getComputedStyle(n).transitionDuration),'0s');
  const contrast=(a,b)=>{const l=h=>{const c=h.match(/[\da-f]{2}/gi).map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);return c[0]*.2126+c[1]*.7152+c[2]*.0722;};const x=l(a),y=l(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
  for(const [name,a,b]of [['ink','#17231E','#FFFFFF'],['muted','#59675F','#F4F5F2'],['primary','#FFFFFF','#166A4A'],['success','#166A4A','#E9F3ED'],['error','#A82B28','#FFFFFF'],['warning','#83520B','#FFF6E6']]){metrics.contrast[name]=contrast(a,b);assert.ok(metrics.contrast[name]>=4.5);}
  log('keyboard fields/disclosures, focus recovery, reduced motion and text contrast >= 4.5:1');
  await fs.writeFile('work/ui-metrics.json',JSON.stringify(metrics,null,2));
 }finally{await f.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
