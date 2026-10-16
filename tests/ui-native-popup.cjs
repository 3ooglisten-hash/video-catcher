const {fixtureContext,longTitle}=require('./ui-fixtures.cjs');
const fs=require('node:fs/promises'),assert=require('node:assert/strict');
(async()=>{const f=await fixtureContext();try{
 const source=await f.context.newPage();await source.goto(f.origin+'/native-ui-fixture');await source.evaluate(title=>document.title=title,longTitle);
 const tab=await f.worker.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url===origin+'/native-ui-fixture'),f.origin);
 await source.waitForTimeout(300);
 await f.worker.evaluate(async({tabId,origin,title})=>chrome.storage.session.set({['tab:'+tabId]:{updated:Date.now(),frames:{},items:Array.from({length:5},(_,i)=>({id:crypto.randomUUID(),url:origin+`/movie-${i}.mp4?token=PRIVATE_FIXTURE`,title:i===0?title:'숲길의 기록 '+(i+1),kind:i===4?'dash':i===0?'hls':'file',mime:'video/mp4',width:1920,height:1080,size:i?1024*1024*32:0,source:i===0?'player':'network',playing:i===0,firstSeen:i,lastSeen:Date.now()}))}}),{tabId:tab.id,origin:f.origin,title:longTitle});
 await source.bringToFront();await f.worker.evaluate(()=>chrome.action.openPopup());await source.waitForTimeout(800);
 const cdp=await f.context.browser().newBrowserCDPSession();const targets=await cdp.send('Target.getTargets');console.log(JSON.stringify(targets.targetInfos.map(t=>({type:t.type,url:t.url})),null,2));
 const target=targets.targetInfos.find(t=>t.url===f.ext+'/popup.html');assert.ok(target,'native action popup exists');
 // Action popups are CDP targets, not normal Playwright tabs. Attach to that actual target.
 const {sessionId}=await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:false});let sequence=0;const pending=new Map();
 cdp.on('Target.receivedMessageFromTarget',event=>{if(event.sessionId!==sessionId)return;const data=JSON.parse(event.message),call=pending.get(data.id);if(call){pending.delete(data.id);data.error?call.reject(Error(data.error.message)):call.resolve(data.result);}});
 const send=async(method,params={})=>{const id=++sequence,promise=new Promise((resolve,reject)=>pending.set(id,{resolve,reject}));await cdp.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id,method,params})});return promise;};
 const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;};
 const screenshot=async name=>{const r=await send('Page.captureScreenshot',{format:'png'});await fs.writeFile('work/'+name+'.png',Buffer.from(r.data,'base64'));};
 const metrics={browser:f.context.browser().version(),target:'chrome.action.openPopup',...await evaluate('({innerWidth,innerHeight,screenWidth:screen.width,scrollWidth:document.documentElement.scrollWidth,scrollHeight:document.documentElement.scrollHeight,count:document.querySelectorAll(".media-card").length})')};
 assert.ok(metrics.innerWidth>=390&&metrics.innerWidth<=410);assert.ok(metrics.innerHeight<=600);assert.ok(metrics.scrollWidth<=metrics.innerWidth);assert.ok(metrics.scrollHeight>metrics.innerHeight);assert.equal(metrics.count,5);
 await screenshot('native-popup-top');
 await evaluate('globalThis.focusedCopy=[...document.querySelectorAll(".copy-action")].at(-1);focusedCopy.focus()');
 assert.ok(await evaluate('(()=>{const r=focusedCopy.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight})()'));
 const before=await evaluate('document.scrollingElement.scrollTop');
 await f.worker.evaluate(async id=>{const key='tab:'+id,state=(await chrome.storage.session.get(key))[key];state.items[0].size=512;await chrome.storage.session.set({[key]:state});},tab.id);await new Promise(r=>setTimeout(r,1300));
 assert.equal(await evaluate('focusedCopy===document.activeElement'),true);assert.equal(await evaluate('document.scrollingElement.scrollTop'),before);metrics.focusAndScrollPreserved=true;
 await screenshot('native-popup-bottom');
 await fs.writeFile('work/native-popup-metrics.json',JSON.stringify(metrics,null,2));console.log('PASS: actual Chrome toolbar popup, viewport/scroll, keyboard last-row reachability, focused node and scroll survive polling');
}finally{await f.close();}})().catch(e=>{console.error(e);process.exitCode=1;});
