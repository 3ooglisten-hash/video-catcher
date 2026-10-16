import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveSource,sourceErrorCode} from '../extension/source-routing.mjs';
import {createPageFetch} from '../extension/hls-page-fetch.mjs';
const job={url:'https://cdn.example/clip.mp4?private=1',sourceTabId:10,sourcePageURL:'https://site.example/watch',sourceDocument:{tabId:10,frameId:7,documentId:'old-document'}};
const frame=(frameId,documentId,known,player=false)=>({frameId,documentId,result:{known,player,playing:player,documentURL:frameId===0?job.sourcePageURL:'https://player.example/embed?private=2'}});

test('extension messaging failure is not misreported as a missing source tab',async()=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,'chrome');
  try {
    Object.defineProperty(globalThis,'chrome',{configurable:true,value:{runtime:{sendMessage:async()=>{throw new Error('Private browser exception https://secret.example/');}}}});
    await assert.rejects(createPageFetch('job')(job.url),error=>{
      assert.equal(error.code,'SOURCE_BRIDGE_FAILED');assert.equal(error.message.includes('secret.example'),false);return true;
    });
  } finally {if(previous)Object.defineProperty(globalThis,'chrome',previous);else delete globalThis.chrome;}
});

test('replaced frame reconnects only to the same media in the same top page',async()=>{
  const api={tabs:{get:async()=>({url:job.sourcePageURL})},scripting:{executeScript:async({target})=>{
    if(target.documentIds)throw new Error('No document with id old-document in tab 10');
    return [frame(0,'main',false),frame(21,'new-document',true,true),frame(22,'ad',false)];
  }}};
  const result=await resolveSource(job,api);assert.equal(result.ok,true);assert.equal(result.source.documentId,'new-document');
  assert.equal(result.diagnostics.sourceResolution,'rediscovered-frame');assert.equal(result.diagnostics.initialSourceError,'SOURCE_FRAME_GONE');
  assert.equal(JSON.stringify(result.diagnostics).includes('private'),false);
});

test('closed/discarded/navigated source tabs are diagnosed before injection',async()=>{
  for(const [get,code] of [[async()=>{throw new Error('No tab with id: 10');},'SOURCE_TAB_CLOSED'],[async()=>({url:job.sourcePageURL,discarded:true}),'SOURCE_TAB_DISCARDED'],[async()=>({url:'https://site.example/unrelated'}),'SOURCE_CHANGED']]) {
    let calls=0;const result=await resolveSource(job,{tabs:{get},scripting:{executeScript:async()=>{calls++;return [];}}});
    assert.equal(result.code,code);assert.equal(calls,0);
  }
});

test('same-document SPA URL changes retain the selected document; a committed replacement or pending navigation is rejected',async()=>{
  const bound={...job,sourcePageDocumentId:'top-original'};
  const tabURL='https://site.example/watch/new-route';
  const api={tabs:{get:async()=>({url:tabURL})},scripting:{executeScript:async({target})=>{
    if(target.frameIds)return [{frameId:0,documentId:'top-original',result:null}];
    return [{frameId:7,documentId:'old-document',result:{known:true,player:true,playing:true,documentURL:'https://player.example/embed/new-route'}}];
  }}};
  const sameDocument=await resolveSource(bound,api);
  assert.equal(sameDocument.ok,true);
  assert.equal(sameDocument.source.documentId,'old-document');

  const replaced=await resolveSource(bound,{tabs:{get:async()=>({url:tabURL})},scripting:{executeScript:async()=>[{frameId:0,documentId:'replacement',result:null}]}});
  assert.equal(replaced.code,'SOURCE_CHANGED');
  let calls=0;
  const navigating=await resolveSource(bound,{tabs:{get:async()=>({url:job.sourcePageURL,pendingUrl:tabURL})},scripting:{executeScript:async()=>{calls++;return [];}}});
  assert.equal(navigating.code,'SOURCE_CHANGED');
  assert.equal(calls,0);
});

test('permission errors are distinct and never leak browser exception URLs',async()=>{
  const result=await resolveSource(job,{tabs:{get:async()=>({url:job.sourcePageURL})},scripting:{executeScript:async()=>{throw new Error('Cannot access contents of url https://private.example/?secret=abc. Extension manifest must request permission.');}}});
  assert.equal(result.code,'SOURCE_PERMISSION_DENIED');assert.equal(result.diagnostics.sourceCheck,'frame-scan');
  assert.equal(JSON.stringify(result).includes('private.example'),false);assert.equal(JSON.stringify(result).includes('secret'),false);
  assert.equal(sourceErrorCode(new Error('Unknown execution failure secret=abc')),'SOURCE_SCRIPT_FAILED');
});

test('empty or ambiguous matches never invent a source frame',async()=>{
  for(const matches of [[],[frame(21,'one',true,true),frame(22,'two',true,true)]]) {
    const result=await resolveSource(job,{tabs:{get:async()=>({url:job.sourcePageURL})},scripting:{executeScript:async({target})=>target.documentIds ? [] : [frame(0,'main',false),...matches]}});
    assert.equal(result.ok,false);assert.equal(result.code,matches.length?'SOURCE_AMBIGUOUS':'SOURCE_NOT_FOUND');
  }
});

test('page navigation during rediscovery is rejected and old jobs cannot guess another document',async()=>{
  let calls=0;
  const api={tabs:{get:async()=>({url:job.sourcePageURL})},scripting:{executeScript:async({target})=>{
    calls++;if(target.documentIds)throw new Error('No document with id old-document');
    return [{...frame(0,'main',true,true),result:{...frame(0,'main',true,true).result,documentURL:'https://site.example/another'}}];
  }}};
  assert.equal((await resolveSource(job,api)).code,'SOURCE_CHANGED');
  calls=0;const {sourcePageURL,...oldJob}=job;
  assert.equal((await resolveSource(oldJob,api)).code,'SOURCE_FRAME_GONE');assert.equal(calls,1);
});
