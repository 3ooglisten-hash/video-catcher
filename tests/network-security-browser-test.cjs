const {launchExtensionContext,executablePath}=require('./runtime.cjs');
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const browserName=path.basename(executablePath).toLowerCase().includes('msedge')?'Edge':'Chrome';
let context;const hits=new Map();
const hit=route=>hits.set(route,(hits.get(route)||0)+1);
const server=http.createServer((req,res)=>{
  const route=req.url.split('?')[0];hit(route);
  if(route==='/source'){res.writeHead(200,{'Content-Type':'text/html'});res.end('<!doctype html><title>Controlled security fixture</title>');return;}
  const redirects={
    '/same-redirect':'/same-target',
    '/cross-redirect':`http://other.example.net:${server.address().port}/cross-target`,
    '/step-one':'/step-two',
    '/step-two':'/final',
    '/loop':'/loop'
  };
  if(redirects[route]){res.writeHead(302,{Location:redirects[route]});res.end();return;}
  if(route==='/downgrade-target'||route.endsWith('-target')||route==='/final'){res.writeHead(200);res.end('should not be reached');return;}
  res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':'8'});res.end('12345678');
});

(async()=>{
  await fs.mkdir('work',{recursive:true});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  const localURL=`http://127.0.0.1:${port}/probe`;
  const reboundURL=`http://media.example.com:${port}/probe`;
  context=await launchExtensionContext(await fs.mkdtemp(path.resolve('work/network-security-profile-')),{executablePath,headless:true,args:[`--host-resolver-rules=MAP media.example.com 127.0.0.1,MAP other.example.net 127.0.0.1` ]});
  const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');
  const ext=worker.url().slice(0,worker.url().lastIndexOf('/'));
  const helper=await context.newPage();await helper.goto(ext+'/help.html');

  const direct=await helper.evaluate(async({localURL,reboundURL})=>{
    const {extensionFetchOptions}=await import(chrome.runtime.getURL('network-security.mjs'));
    const request=async url=>{
      let options;
      try{options=extensionFetchOptions(url,{},undefined,{allowHttp:true,allowedOrigins:[new URL(url).origin]});}
      catch(error){return error.code||error.name;}
      try{const response=await fetch(url,options);await response.body?.cancel();return `HTTP_${response.status}`;}
      catch(error){return error.name;}
    };
    return {literal:await request(localURL),rebound:await request(reboundURL),addressSpace:new Request('https://example.com/',{targetAddressSpace:'public'}).targetAddressSpace};
  },{localURL,reboundURL});
  assert.equal(direct.literal,'LOCAL_NETWORK_BLOCKED');
  assert.notEqual(direct.rebound,'HTTP_200','the browser must reject a public hostname resolved to loopback');
  assert.equal(direct.addressSpace,'public');
  assert.equal(hits.get('/probe')||0,0,'no network request may reach a blocked literal or rebound destination');
  const retry=await helper.evaluate(async url=>{
    const {createFileFetch}=await import(chrome.runtime.getURL('file-request.mjs'));
    const {createHlsFetch}=await import(chrome.runtime.getURL('hls-request.mjs'));
    let pageCalls=0;
    const options={pageFetch:async()=>{pageCalls++;return new Response('unexpected');},allowHttp:()=>true,allowedOrigins:()=>[new URL(url).origin]};
    const file=createFileFetch({...options,directFetch:fetch});
    const hls=createHlsFetch({...options,directFetch:fetch});
    const errors=[];
    for(const request of [()=>file(url,{mediaStage:'file-fetch'}),()=>hls(url,{mediaStage:'playlist-fetch'})]){
      try{await request();errors.push('unexpected-success');}catch(error){errors.push(error.code||error.name);}
    }
    return {errors,pageCalls};
  },localURL);
  assert.deepEqual(retry.errors,['LOCAL_NETWORK_BLOCKED','LOCAL_NETWORK_BLOCKED']);
  assert.equal(retry.pageCalls,0,'file and HLS policy denials never start an original-page retry');
  assert.equal(hits.get('/probe')||0,0,'policy denials and their fallback paths send no request');

  const sourceURL=`http://media.example.com:${port}/source`,mediaURL=`http://media.example.com:${port}/media`;
  const source=await context.newPage();await source.goto(sourceURL);
  const pageResult=await helper.evaluate(async({sourceURL,mediaURL,localURL})=>{
    const [tab]=await chrome.tabs.query({url:sourceURL});if(!tab)throw new Error('controlled source tab missing');
    const target={tabId:tab.id,frameIds:[0]};
    await chrome.scripting.executeScript({target,func:()=>{globalThis.__videoCatcherInspectMedia=()=>({known:true});}});
    const {pageTransfer}=await import(chrome.runtime.getURL('page-transfer.mjs'));
    const jobId=crypto.randomUUID(),transferId=crypto.randomUUID();
    const [rebound]=await chrome.scripting.executeScript({target,func:pageTransfer,args:['begin',jobId,transferId,mediaURL,null,mediaURL,sourceURL,[new URL(mediaURL).origin],true,'media']});
    await chrome.scripting.executeScript({target,func:pageTransfer,args:['cancel',jobId,transferId,mediaURL,null,mediaURL,sourceURL,[new URL(mediaURL).origin],true,'media']});
    const [literal]=await chrome.scripting.executeScript({target,func:pageTransfer,args:['begin',jobId,crypto.randomUUID(),localURL,null,localURL,sourceURL,[new URL(localURL).origin],true,'media']});
    return {rebound:rebound.result.code,literal:literal.result.code};
  },{sourceURL,mediaURL,localURL});
  assert.notEqual(pageResult.rebound,'PAGE_STARTED','page-context request to a rebound private address must stop');
  assert.equal(pageResult.literal,'LOCAL_NETWORK_BLOCKED');
  assert.equal(hits.get('/media')||0,0,'page-context block must happen before the controlled target receives a request');
  assert.equal(hits.get('/probe')||0,0);

  const localSource=await context.newPage();await localSource.goto(`http://127.0.0.1:${port}/source`);
  const redirectResults=await localSource.evaluate(async()=>{
    const values={};
    for(const [name,url] of Object.entries({same:'/same-redirect',cross:'/cross-redirect',multi:'/step-one',loop:'/loop'})){
      const response=await fetch(url,{redirect:'manual'});
      values[name]={type:response.type,status:response.status,redirected:response.redirected};
    }
    return values;
  });
  for(const result of Object.values(redirectResults))assert.deepEqual(result,{type:'opaqueredirect',status:0,redirected:false});
  assert.equal(hits.get('/same-redirect'),1);assert.equal(hits.get('/same-target')||0,0);
  assert.equal(hits.get('/cross-redirect'),1);assert.equal(hits.get('/cross-target')||0,0);
  assert.equal(hits.get('/step-one'),1);assert.equal(hits.get('/step-two')||0,0);assert.equal(hits.get('/final')||0,0);
  assert.equal(hits.get('/loop'),1,'manual mode stops a redirect loop at its first response');

  let httpsEntry=0,httpsTarget=0;
  await context.route('https://secure.example.net/**',async route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/source')return route.fulfill({status:200,contentType:'text/html',body:'<!doctype html><title>HTTPS redirect fixture</title>'});
    if(url.pathname==='/downgrade')httpsEntry++;
    return route.fulfill({status:302,headers:{location:`http://127.0.0.1:${port}/downgrade-target`},body:''});
  });
  await context.route(`http://127.0.0.1:${port}/downgrade-target`,async route=>{httpsTarget++;await route.fulfill({status:200,body:'unexpected'});});
  const secure=await context.newPage();await secure.goto('https://secure.example.net/source');
  const downgrade=await secure.evaluate(async()=>{const response=await fetch('/downgrade',{redirect:'manual'});return {type:response.type,status:response.status,redirected:response.redirected};});
  assert.deepEqual(downgrade,{type:'opaqueredirect',status:0,redirected:false});
  assert.equal(httpsEntry,1);assert.equal(httpsTarget,0);assert.equal(hits.get('/downgrade-target')||0,0,'HTTPS downgrade destination was never requested');
  console.log(`PASS: ${browserName} blocks literal and DNS-rebound loopback before delivery from extension and source-page paths`);
  console.log('PASS: manual redirect mode stops same-origin, cross-origin, multi-hop, loop and HTTPS-to-HTTP transitions before the next request');
  await secure.close();await localSource.close();await source.close();await helper.close();
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await context?.close();await new Promise(resolve=>server.close(resolve));});
