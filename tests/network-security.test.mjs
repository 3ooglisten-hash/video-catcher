import test from 'node:test';
import assert from 'node:assert/strict';
import {assertNoRedirectResponse,assertRequestTarget,extensionFetchOptions,isLocalNetworkURL,pageMayFetchURL,supportsPublicAddressSpace} from '../extension/network-security.mjs';
import {pageTransfer} from '../extension/page-transfer.mjs';

test('blocks loopback, private, link-local, reserved and browser-canonicalized IP targets',()=>{
  for(const url of [
    'http://localhost/','http://printer/','http://device.local/','http://foo.internal/','http://service.test/',
    'http://127.0.0.1/','http://127.1/','http://0x7f000001/','http://2130706433/','http://10.3.2.1/','http://172.20.0.1/',
    'http://192.168.1.1/','http://169.254.169.254/latest/meta-data','http://100.64.0.1/','http://192.0.2.1/',
    'http://[::1]/','http://[fd00::1]/','http://[fe80::1]/','http://[::ffff:127.0.0.1]/','http://[2002:7f00:1::1]/','http://[3fff::1]/','not a URL'
  ])assert.equal(isLocalNetworkURL(url),true,url);
});

test('allows public DNS and global unicast addresses at the lexical check only',()=>{
  for(const url of ['https://example.com/video.mp4','https://media.example.com/stream.m3u8','https://8.8.8.8/video','https://[2606:4700:4700::1111]/video'])
    assert.equal(isLocalNetworkURL(url),false,url);
});

test('HTTPS default, task-scoped HTTP exception, origin allowlist and no ambient cookies',()=>{
  const url='https://media.example.com/video.mp4';
  const options=extensionFetchOptions(url,{credentials:'include',redirect:'follow',headers:{Accept:'video/*'}},true,{allowedOrigins:['https://media.example.com']});
  assert.equal(options.credentials,'omit');assert.equal(options.redirect,'manual');assert.equal(options.targetAddressSpace,'public');
  assert.deepEqual(options.headers,{Accept:'video/*'});
  assert.throws(()=>assertRequestTarget('http://media.example.com/video'),{code:'HTTP_NOT_ALLOWED'});
  assert.throws(()=>assertRequestTarget('http://media.example.com/key',{allowHttp:true,allowedOrigins:['http://media.example.com'],purpose:'key'}),{code:'HTTP_KEY_BLOCKED'});
  assert.throws(()=>assertRequestTarget(url,{allowedOrigins:['https://other.example.com']}),{code:'REQUEST_ORIGIN_NOT_APPROVED'});
  assert.throws(()=>assertRequestTarget('http://127.0.0.1/video',{allowHttp:true}),{code:'LOCAL_NETWORK_BLOCKED'});
  const http=extensionFetchOptions('http://media.example.com/video',{credentials:'include'},true,{allowHttp:true,allowedOrigins:['http://media.example.com']});
  assert.equal(http.credentials,'omit');assert.equal(http.redirect,'manual');
  assert.throws(()=>extensionFetchOptions(url,{},false,{allowedOrigins:['https://media.example.com']}),{code:'NETWORK_SECURITY_UNAVAILABLE'});
});

test('source-page access never uses same-origin as an exception for local destinations',()=>{
  const source='https://site.example.com/watch';
  assert.equal(pageMayFetchURL('http://127.0.0.1:8080/media',source,{allowHttp:true}),false);
  assert.equal(pageMayFetchURL('https://router.local/media','https://router.local/watch'),false);
  assert.equal(pageMayFetchURL('https://site.example.com/video.mp4',source),true);
  assert.equal(pageMayFetchURL('http://site.example.com/video.mp4',source),false);
});

test('address-space support detection fails closed and accepts browsers that expose the feature',()=>{
  class SupportedRequest{constructor(_url,options){this.targetAddressSpace=options.targetAddressSpace;}}
  class UnsupportedRequest{constructor(){this.targetAddressSpace=undefined;}}
  assert.equal(supportsPublicAddressSpace(SupportedRequest),true);
  assert.equal(supportsPublicAddressSpace(UnsupportedRequest),false);
  assert.equal(supportsPublicAddressSpace(null),false);
});

test('source-page bridge rejects private targets before fetch, including same-origin and mapped IPv6 forms',async()=>{
  const names=['location','fetch','Request','__videoCatcherPageTransfers'];
  const originals=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));let hits=0;
  try{
    Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'http://127.0.0.1/watch',origin:'http://127.0.0.1'}});
    Object.defineProperty(globalThis,'fetch',{configurable:true,writable:true,value:async()=>{hits++;return new Response('unexpected');}});
    const job='11111111-1111-4111-8111-111111111111';
    for(const [index,url] of ['http://127.0.0.1/media.mp4','http://2130706433/media.mp4','http://[::ffff:127.0.0.1]/media.mp4','http://[fd00::1]/media.mp4'].entries()){
      const result=await pageTransfer('begin',job,`${index+1}2222222-2222-4222-8222-222222222222`,url,null,url,null,[new URL(url).origin],true,'media');
      assert.equal(result.code,'LOCAL_NETWORK_BLOCKED',url);
    }
    assert.equal(hits,0);
  }finally{for(const[name,descriptor]of originals){if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];}}
});

test('page bridge pins public address space, scopes key referrer and blocks automatic redirects',async()=>{
  const names=['location','fetch','Request','performance','document','__videoCatcherPageTransfers'];
  const originals=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));let outgoing;
  try{
    const url='https://media.example.com/video.mp4';
    Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'https://media.example.com/watch?private=x',origin:'https://media.example.com'}});
    Object.defineProperty(globalThis,'Request',{configurable:true,writable:true,value:class{constructor(_url,options){this.targetAddressSpace=options.targetAddressSpace;}}});
    Object.defineProperty(globalThis,'performance',{configurable:true,value:{getEntriesByType:()=>[{name:url}]}});
    Object.defineProperty(globalThis,'document',{configurable:true,value:{querySelectorAll:()=>[]}});
    Object.defineProperty(globalThis,'fetch',{configurable:true,writable:true,value:async(_url,options)=>{outgoing=options;return new Response(new Uint8Array([1,2,3]),{headers:{'retry-after':'60'}});}});
    const job='33333333-3333-4333-8333-333333333333',transfer='44444444-4444-4444-8444-444444444444';
    const args=[url,null,url,null,['https://media.example.com'],false,'media'];
    const started=await pageTransfer('begin',job,transfer,...args);
    assert.equal(started.code,'PAGE_STARTED');assert.deepEqual(started.headers.find(([name])=>name==='retry-after'),['retry-after','60']);
    assert.equal(outgoing.targetAddressSpace,'public');assert.equal(outgoing.redirect,'manual');
    assert.equal(outgoing.credentials,'same-origin');assert.equal(outgoing.referrerPolicy,'origin');
    await pageTransfer('cancel',job,transfer,...args);
    const keyUrl='https://media.example.com/key?ticket=synthetic',keyTransfer='77777777-7777-4777-8777-777777777777';
    const keyArgs=[keyUrl,null,url,null,['https://media.example.com'],false,'key'];
    const keyStarted=await pageTransfer('begin',job,keyTransfer,...keyArgs);
    assert.equal(keyStarted.code,'PAGE_STARTED');assert.equal(outgoing.targetAddressSpace,'public');
    assert.equal(outgoing.redirect,'manual');assert.equal(outgoing.credentials,'same-origin');
    assert.equal(outgoing.referrerPolicy,'strict-origin-when-cross-origin');
    await pageTransfer('cancel',job,keyTransfer,...keyArgs);
  }finally{for(const[name,descriptor]of originals){if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];}}
});

test('manual redirects are identified and never followed to Location',async()=>{
  const names=['location','fetch','Request','performance','document','__videoCatcherPageTransfers'];
  const originals=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));let hits=0;
  try{
    const url='https://media.example.com/redirect';
    Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'https://media.example.com/watch',origin:'https://media.example.com'}});
    Object.defineProperty(globalThis,'Request',{configurable:true,writable:true,value:class{constructor(_url,options){this.targetAddressSpace=options.targetAddressSpace;}}});
    Object.defineProperty(globalThis,'performance',{configurable:true,value:{getEntriesByType:()=>[{name:url}]}});
    Object.defineProperty(globalThis,'document',{configurable:true,value:{querySelectorAll:()=>[]}});
    Object.defineProperty(globalThis,'fetch',{configurable:true,writable:true,value:async()=>{hits++;return new Response(null,{status:302,headers:{location:'https://unapproved.example/landing'}});}});
    const job='55555555-5555-4555-8555-555555555555',transfer='66666666-6666-4666-8666-666666666666';
    const result=await pageTransfer('begin',job,transfer,url,null,url,null,['https://media.example.com'],false,'media');
    assert.equal(result.code,'REQUEST_REDIRECT_BLOCKED');assert.equal(hits,1);
    assert.throws(()=>assertNoRedirectResponse({type:'opaqueredirect',status:0}),{code:'REQUEST_REDIRECT_BLOCKED'});
  }finally{for(const[name,descriptor]of originals){if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];}}
});
