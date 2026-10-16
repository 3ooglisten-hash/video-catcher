const playwright=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs=require('node:fs/promises'),path=require('node:path');
const http=require('node:http');
const executablePath=process.env.BROWSER_EXECUTABLE || playwright.chromium.executablePath();

async function installLocalHttpsFixture(context,port){
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid controlled fixture port.');
  const origin=`https://fixture.example.com:${port}`;
  await context.route(`${origin}/**`,async route=>{
    const request=route.request(),url=new URL(request.url());
    const headers={...await request.allHeaders(),host:url.host};
    delete headers['accept-encoding'];delete headers['content-length'];delete headers.connection;
    const body=request.postDataBuffer();
    let upstream,clientClosed=false;
    const onFailed=failed=>{if(failed===request){clientClosed=true;upstream?.destroy(new Error('Synthetic browser request canceled.'));}};
    context.on('requestfailed',onFailed);
    let response;
    try{
      response=await new Promise((resolve,reject)=>{
        upstream=http.request({hostname:'127.0.0.1',port,method:request.method(),path:url.pathname+url.search,headers},result=>{
          const chunks=[];result.on('data',chunk=>chunks.push(chunk));result.on('end',()=>resolve({status:result.statusCode||200,headers:result.headers,body:Buffer.concat(chunks)}));
        });
        upstream.on('error',reject);if(body?.length)upstream.write(body);upstream.end();
      });
    }catch(error){if(!clientClosed)throw error;return;}
    finally{context.off('requestfailed',onFailed);}
    const outgoing={};
    for(const [name,value]of Object.entries(response.headers)){
      if(['connection','keep-alive','transfer-encoding','upgrade'].includes(name))continue;
      outgoing[name]=Array.isArray(value)?value.join('\n'):String(value);
    }
    outgoing['access-control-allow-origin']='*';
    await route.fulfill({status:response.status,headers:outgoing,body:response.body});
  });
  return origin;
}

async function launchExtensionContext(profile,options={}) {
  // Only test-created, empty profiles inside this workspace may be used.
  const relative=path.relative(path.resolve('work'),path.resolve(profile));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || (await fs.readdir(profile)).length) {
    throw new Error('Extension tests require a new empty profile inside work/.');
  }
  const extension=await fs.realpath(path.resolve(process.env.EXTENSION_DIR || 'extension'));
  const manifest=JSON.parse(await fs.readFile(path.join(extension,'manifest.json'),'utf8'));
  if ((options.args || []).some(arg=>/^--(?:load-extension|disable-extensions|disable-web-security|no-sandbox)/.test(arg))) {
    throw new Error('Obsolete extension or security-disabling flags are not allowed.');
  }
  const context=await playwright.chromium.launchPersistentContext(profile,{
    ...options,executablePath,chromiumSandbox:true,
    ignoreDefaultArgs:['--disable-extensions'],
    args:[...(options.args || []),'--enable-unsafe-extension-debugging']
  });
  try {
    // Playwright uses a local debugging pipe. No debugging TCP port is opened.
    // Chrome's extension debugging API replaces the removed --load-extension.
    const cdp=await context.browser().newBrowserCDPSession();
    const {product}=await cdp.send('Browser.getVersion');
    const {id}=await cdp.send('Extensions.loadUnpacked',{path:extension});
    const match=w=>w.url()===`chrome-extension://${id}/${manifest.background.service_worker}`;
    const worker=context.serviceWorkers().find(match) || await context.waitForEvent('serviceworker',{predicate:match,timeout:15000});
    const loaded=await worker.evaluate(()=>({id:chrome.runtime.id,version:chrome.runtime.getManifest().version}));
    if (loaded.id!==id || loaded.version!==manifest.version) throw new Error('Wrong extension loaded.');
    if(process.env.TEST_HTTP_FIXTURE_PORT)await installLocalHttpsFixture(context,Number(process.env.TEST_HTTP_FIXTURE_PORT));
    console.log(`ENV ${product}; extension ${loaded.version}; loader=Extensions.loadUnpacked; freshProfile=true; sandbox=true`);
    await cdp.detach();
    return context;
  } catch (cause) {
    await context.close();
    throw new Error('Extension API load failed before tests. Use a browser supporting Extensions.loadUnpacked; see TESTING.ko.txt.',{cause});
  }
}
module.exports={playwright,executablePath,launchExtensionContext,installLocalHttpsFixture};
