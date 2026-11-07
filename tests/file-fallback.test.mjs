import test from 'node:test';
import assert from 'node:assert/strict';
import {createFileFetch} from '../extension/file-request.mjs';
import {transferFile} from '../extension/file-core.mjs';
import {pageTransfer} from '../extension/page-transfer.mjs';

const url='https://media.example.com/clip.webm?token=private';
const bytes=Uint8Array.from([26,69,223,163,1,2,3,4]);
const good=()=>new Response(bytes,{headers:{'content-type':'video/webm','content-length':String(bytes.length)}});
const sink=()=>({writes:[],closed:false,aborted:false,async write(v){this.writes.push(v);},async close(){this.closed=true;},async abort(){this.aborted=true;}});

test('a 403 never silently retries in the original page or commits partial output',async()=>{
  let pageCalls=0,directCalls=0;const writable=sink();
  const fetchImpl=createFileFetch({directFetch:async()=>{directCalls++;return new Response('deny',{status:403});},
    pageFetch:async()=>{pageCalls++;return good();},allowedOrigins:()=>['https://media.example.com']});
  await assert.rejects(transferFile(url,{writable,fetchImpl}),error=>error.code==='HTTP_403'&&error.httpStatus===403);
  assert.equal(directCalls,1);assert.equal(pageCalls,0);assert.equal(writable.closed,false);assert.equal(writable.aborted,true);assert.deepEqual(writable.writes,[]);
});

test('the original-page attempt runs only after the caller explicitly selects that mode',async()=>{
  let directCalls=0,pageCalls=0,pageOptions;const writable=sink();
  const fetchImpl=createFileFetch({getMode:()=> 'original-page',directFetch:async()=>{directCalls++;return good();},
    pageFetch:async(actual,options)=>{pageCalls++;pageOptions=options;assert.equal(actual,url);return good();},
    allowedOrigins:()=>['https://media.example.com']});
  const result=await transferFile(url,{writable,fetchImpl,maxBytes:1});
  assert.equal(result.bytes,bytes.length);assert.equal(directCalls,0);assert.equal(pageCalls,1);
  assert.equal(pageOptions.credentials,'same-origin');assert.equal(writable.closed,true);assert.equal(writable.aborted,false);
  assert.deepEqual(Buffer.concat(writable.writes),Buffer.from(bytes));
});

test('HTML and network failures wait for a separate user-selected page retry',async()=>{
  for(const directFetch of [async()=>new Response('<html>deny</html>',{headers:{'content-type':'text/html'}}),async()=>{throw new TypeError('Failed to fetch');}]) {
    let pageCalls=0;
    await assert.rejects(transferFile(url,{fetchImpl:createFileFetch({directFetch,pageFetch:async()=>{pageCalls++;return good();},allowedOrigins:()=>['https://media.example.com']})}));
    assert.equal(pageCalls,0);
  }
  let calls=0;
  await transferFile(url,{fetchImpl:createFileFetch({directFetch:async()=>good(),pageFetch:async()=>{calls++;return good();},allowedOrigins:()=>['https://media.example.com']})});
  assert.equal(calls,0);
});

test('request policy rejection is not converted into a page retry',async()=>{
  let directCalls=0,pageCalls=0;
  await assert.rejects(transferFile('http://media.example.com/clip.webm',{fetchImpl:createFileFetch({
    directFetch:async()=>{directCalls++;return good();},pageFetch:async()=>{pageCalls++;return good();},
    allowedOrigins:()=>['http://media.example.com']})}),{code:'HTTP_NOT_ALLOWED'});
  assert.equal(directCalls,0);assert.equal(pageCalls,0);
});

test('cancellation and file write failures never launch another request',async()=>{
  const controller=new AbortController();let calls=0;
  const fetchImpl=createFileFetch({directFetch:async()=>{controller.abort();return new Response('deny',{status:403});},pageFetch:async()=>{calls++;return good();},allowedOrigins:()=>['https://media.example.com']});
  await assert.rejects(transferFile(url,{signal:controller.signal,fetchImpl}),{name:'AbortError'});assert.equal(calls,0);
  const writable=sink();writable.write=async()=>{throw new DOMException('Disk full','QuotaExceededError');};
  await assert.rejects(transferFile(url,{writable,fetchImpl:createFileFetch({directFetch:async()=>good(),pageFetch:async()=>{calls++;return good();},allowedOrigins:()=>['https://media.example.com']})}),{name:'QuotaExceededError',stage:'file-write',httpStatus:200});
  assert.equal(calls,0);assert.equal(writable.closed,false);assert.equal(writable.aborted,true);
});

test('original-page transfer keeps its inactivity timeout, origin policy and cancellation',async()=>{
  const names=['setTimeout','clearTimeout','fetch','performance','document','location','Request','__videoCatcherPageTransfers'];
  const originals=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const timers=new Map();let clock=0,next=1;
  const advance=ms=>{clock+=ms;for(const [id,timer] of [...timers])if(timer.at<=clock){timers.delete(id);timer.fn();}};
  const data=new Uint8Array(32768*4).fill(73),allowed=['https://media.example.com'];
  try {
    Object.defineProperty(globalThis,'setTimeout',{configurable:true,writable:true,value:(fn,ms)=>{const id=next++;timers.set(id,{fn,at:clock+ms});return id;}});
    Object.defineProperty(globalThis,'clearTimeout',{configurable:true,writable:true,value:id=>timers.delete(id)});
    Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'https://media.example.com/source',origin:'https://media.example.com'}});
    Object.defineProperty(globalThis,'Request',{configurable:true,writable:true,value:class{constructor(_url,options){this.targetAddressSpace=options.targetAddressSpace;}}});
    Object.defineProperty(globalThis,'performance',{configurable:true,value:{getEntriesByType:()=>[{name:url}]}});
    Object.defineProperty(globalThis,'document',{configurable:true,value:{querySelectorAll:()=>[]}});
    Object.defineProperty(globalThis,'fetch',{configurable:true,writable:true,value:async()=>new Response(data)});
    const args=[url,null,url,null,allowed,false,'media'];
    const begin=()=>pageTransfer('begin','job','transfer',...args),pull=()=>pageTransfer('pull','job','transfer',...args);
    assert.equal((await begin()).code,'PAGE_STARTED');
    const parts=[];
    // 1.22: buffered network reads are coalesced into messages of at most 1 MiB.
    let done=false;
    for(let i=0;i<8&&!done;i++){advance(30000);const chunk=await pull();if(chunk.code==='PAGE_DONE'){done=true;break;}assert.equal(chunk.code,'PAGE_CHUNK');const bytes=Buffer.from(chunk.data,'base64');assert.ok(bytes.length<=1048576);parts.push(bytes);}
    assert.ok(done,'the stream ends with PAGE_DONE');assert.ok(parts.length<=4,'reads are coalesced');
    assert.deepEqual(Buffer.concat(parts),Buffer.from(data));assert.equal(globalThis.__videoCatcherPageTransfers.size,0);assert.equal(timers.size,0);
    await begin();advance(46000);assert.equal((await pull()).code,'PAGE_CHUNK');
    advance(300001);assert.equal((await pull()).code,'PAGE_STREAM_EXPIRED');
    assert.equal(globalThis.__videoCatcherPageTransfers.size,0);assert.equal(timers.size,0);
    globalThis.fetch=async(_url,{signal})=>new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    const pending=begin();advance(45001);assert.equal((await pending).code,'PAGE_TIMEOUT');assert.equal(globalThis.__videoCatcherPageTransfers.size,0);assert.equal(timers.size,0);
  }finally{for(const[name,descriptor]of originals){if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];}}
});
