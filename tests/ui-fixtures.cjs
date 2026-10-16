// UI-only fixtures. No production site, credentials, or real media is used.
const {launchExtensionContext,executablePath}=require('./runtime.cjs');
 const fs=require('node:fs/promises'),path=require('node:path');
const longTitle='바람이 머무는 숲길에서 만난 여름의 기록 — 긴 한국어 제목과 함께 천천히 걷는 오후의 풍경';
const jobId='11111111-1111-4111-8111-111111111111';
async function fixtureContext(){
 const ts=Buffer.alloc(188*500);for(let i=0;i<ts.length;i+=188)ts[i]=71;
 const mp4=Buffer.from([0,0,0,8,102,116,121,112]),part=Buffer.from([0,0,0,8,109,111,111,102]);
 await fs.mkdir('work',{recursive:true});
 // UI network responses are synthetic. Keep the request URLs on a public test
 // hostname so production SSRF guards remain active without contacting a site.
 const origin='https://media.example.com';
 const context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/ui-profile-')),{executablePath,headless:!process.env.UI_HEADED,viewport:{width:1280,height:1000}});
 const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');const ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
 const open=async(kind='file',state='ready')=>{
  const page=await context.newPage();
  await page.addInitScript(({origin,jobId,longTitle,kind,state,fixtureBytes})=>{
   const data={kind:kind==='file'?'file':'hls',title:longTitle,url:origin+(kind==='file'?'/'+(state==='error'?'error':'movie')+'.mp4':'/'+kind+'.m3u8'),mime:kind==='file'?'video/mp4':'application/vnd.apple.mpegurl',created:Date.now()};
   const tab={id:8675309,url:origin+'/source',title:longTitle};
   const items=[{id:'a',kind:'hls',title:longTitle,url:origin+'/zip.m3u8?token=SECRET_FIXTURE',source:'player',playing:true,width:1920,height:1080},{id:'b',kind:'file',title:'나뭇잎 사이로 스며드는 햇살',url:origin+'/movie.mp4?token=SECRET_FIXTURE',mime:'video/mp4',source:'network',size:152000000},{id:'c',kind:'dash',title:'저녁 산책 · 스트리밍 영상',url:origin+'/manifest.mpd?token=SECRET_FIXTURE',source:'network'}].map((v,i)=>({...v,firstSeen:i}));
   window.uiFixture={data,items:['empty','blob','protected','blocked','access-error'].includes(state)?[]:items,frames:state==='blob'?{0:{blob:true}}:state==='protected'?{0:{encrypted:true}}:{},opened:[],copied:[]};
   const fixtureResponse=(body,type='application/octet-stream',status=200,headers={})=>new Response(body,{status,headers:{'Content-Type':type,...headers}});
   window.fetch=async url=>{
    const route=new URL(url).pathname;
    if(uiFixture.failPart&&/(?:part\.mp4|one\.ts)$/.test(route))return fixtureResponse('denied','text/plain',403);
    if(route.endsWith('.m3u8')){
     if(route==='/master.m3u8')return fixtureResponse('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360\n/ts.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\n/mp4.m3u8\n','application/vnd.apple.mpegurl');
     const playlist=route==='/mp4.m3u8'?'#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="/init.mp4"\n#EXTINF:4,\n/part.mp4\n#EXT-X-ENDLIST\n':'#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n/one.ts\n'+(route==='/zip.m3u8'?'#EXT-X-DISCONTINUITY\n':'')+'#EXTINF:4,\n/two.ts\n#EXT-X-ENDLIST\n';
     return fixtureResponse(playlist,'application/vnd.apple.mpegurl');
    }
    if(route.endsWith('.ts'))return fixtureResponse(new Uint8Array(fixtureBytes.ts),'video/mp2t');
    if(route==='/init.mp4')return fixtureResponse(new Uint8Array(fixtureBytes.init),'video/mp4');
    if(route==='/part.mp4')return fixtureResponse(new Uint8Array(fixtureBytes.part),'video/mp4');
    if(route==='/error.mp4')return fixtureResponse('denied','text/plain',403);
    if(route==='/movie.mp4')return new Response(new ReadableStream({start(controller){controller.enqueue(new Uint8Array(fixtureBytes.init));let count=0;const timer=setInterval(()=>{if(++count===8){clearInterval(timer);controller.close();}else controller.enqueue(new Uint8Array(65536));},180);}}),{headers:{'Content-Type':'video/mp4'}});
    return fixtureResponse('');
   };
   if(state==='blocked')tab.url='chrome://extensions/';
   chrome.tabs.query=async()=>[tab];chrome.tabs.create=async args=>{uiFixture.opened.push(args);return {id:99};};
   chrome.storage.session.get=async()=>({['job:'+jobId]:uiFixture.data});
   chrome.runtime.sendMessage=async message=>{
    if(message.type==='SETUP_JOB'){if(state==='loading'&&!uiFixture.setupReleased)await new Promise(r=>uiFixture.releaseSetup=()=>{uiFixture.setupReleased=true;r();});return {ok:true,job:uiFixture.data};}
    if(message.type==='LIST')return {ok:true,items:uiFixture.items,frames:uiFixture.frames};
    if(message.type==='SCAN'&&['blocked','access-error'].includes(state))return {ok:false,error:'Unavailable'};
    if(message.type==='FIND_FILE_SOURCES')return {ok:true,diagnostics:{sourceVideoCount:1},candidates:[{id:'candidate',playing:true,host:'127.0.0.1',width:1920,height:1080}]};
    if(message.type==='SELECT_FILE_SOURCE')return {ok:true,job:uiFixture.data};
    if(message.type==='DOWNLOAD'||message.type==='OPEN_HLS')uiFixture.opened.push(message);
    return {ok:true};
   };
   Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{if(uiFixture.clipboardBlocked)throw Error('blocked');if(uiFixture.holdCopy)await new Promise(r=>uiFixture.releaseCopy=r);uiFixture.copied.push(text);}}});
   window.showSaveFilePicker=async()=>({createWritable:async()=>({write:async()=>{},close:async()=>{if(uiFixture.holdCommit)await new Promise(r=>uiFixture.releaseCommit=r);},abort:async()=>{}})});
   if(state==='fallback')delete window.showSaveFilePicker;
  },{origin,jobId,longTitle,kind,state,fixtureBytes:{ts:Array.from(ts),init:Array.from(mp4),part:Array.from(part)}});
  await page.goto(ext+'/'+(kind==='popup'||kind==='help'?kind:kind==='file'?'file':'hls')+'.html'+(kind==='popup'||kind==='help'?'':'#'+jobId));
  if(!['popup','help'].includes(kind)&&state!=='loading')await page.waitForFunction(()=>!document.getElementById('start').disabled||document.getElementById('status').classList.contains('error'));
  if(kind==='popup')await page.waitForFunction(()=>!document.getElementById('refresh').disabled);
  return page;
 };
 return {context,origin,ext,worker,open,close:async()=>{await context.close();}};
}
module.exports={fixtureContext,longTitle,jobId};
if(require.main===module)(async()=>{const f=await fixtureContext();try{const prefix=process.env.UI_PREFIX||'before';for(const kind of ['popup','file','ts','mp4','zip','help']){const p=await f.open(kind);if(kind==='popup')await p.setViewportSize({width:410,height:590});await p.screenshot({path:'work/'+prefix+'-'+kind+'.png',fullPage:true});await p.close();}const p=await f.open('popup','empty');await p.setViewportSize({width:410,height:590});await p.screenshot({path:'work/'+prefix+'-empty.png',fullPage:true});console.log('PASS: captured actual extension HTML and UI scripts with local fake inputs');}finally{await f.close();}})().catch(e=>{console.error(e);process.exitCode=1;});
