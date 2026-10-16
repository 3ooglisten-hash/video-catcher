const path=require('node:path'),{pathToFileURL}=require('node:url'),assert=require('node:assert/strict');
(async()=>{
 const base=path.resolve(process.env.EXTENSION_DIR || 'extension'),old=process.env.EXPECT_VULNERABLE==='1';
 const {transferFile}=await import(pathToFileURL(path.join(base,'file-core.mjs'))),{diagnostic}=await import(pathToFileURL(path.join(base,'download-utils.mjs'))),{resolveSource}=await import(pathToFileURL(path.join(base,'source-routing.mjs')));
 for(const [name,response] of [['split',()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('<ht'));c.enqueue(new TextEncoder().encode('ml>login</html>'));c.close();}}),{headers:{'content-type':'application/octet-stream'}})],['short206',()=>new Response('abc',{status:206,headers:{'content-type':'video/mp4','content-range':'bytes 0-99/100'}})]]){
  let closed=false;try{await transferFile('https://fixture.invalid/media',{writable:{async write(){},async close(){closed=true;},async abort(){}},fetchImpl:async()=>response()});}catch{}
  assert.equal(closed,old);console.log((old?'REPRODUCED: ':'PASS: ')+name+(old?' commits invalid file':' refuses commit'));
 }
 globalThis.chrome={runtime:{getManifest:()=>({version:'fixture'})}};const report=diagnostic({url:'https://private-secret.fixture.invalid/path',kind:'file'},'Error','buffer',{reason:'private-secret',firstAttempt:{url:'private-secret'}});assert.equal(report.includes('private-secret'),old);console.log(old?'REPRODUCED: diagnostic copies identifier hostname and arbitrary nested failure':'PASS: diagnostic excludes identifier hostname and nested failure');
 const job={url:'https://fixture.invalid/video',sourceTabId:1,sourcePageURL:'https://fixture.invalid/#one',sourceDocument:{tabId:1,frameId:0,documentId:'one'}};
 const result=await resolveSource(job,{tabs:{get:async()=>({url:'https://fixture.invalid/#two'})},scripting:{executeScript:async()=>[{frameId:0,documentId:'one',result:{known:true,player:true,documentURL:'https://fixture.invalid/#two'}}]}});assert.equal(result.ok,old);console.log(old?'REPRODUCED: hash navigation accepted as same page':'PASS: hash navigation rejected');
})().catch(e=>{console.error(e);process.exitCode=1;});
