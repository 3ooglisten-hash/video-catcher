import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectMediaSource} from '../extension/source-routing.mjs';
const streamId='11111111-2222-3333-4444-555555555555';
test('HTML playlist detection requires matching config, CDN, stream directory and an observed fetch/XHR',()=>{
  const names=['document','performance','location','__videoCatcherResourceURLs','__videoCatcherRequestHistory','__videoCatcherMediaRoots'];
  const originals=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const config={streamId,cdnHosts:['cdn.example'],playlistExt:'html'};
  const valid=`https://cdn.example/${streamId}/playlist.html?token=private`;
  let entries=[
    {name:valid,initiatorType:'xmlhttprequest'},
    {name:`https://cdn.example/${streamId}/unrelated.html`,initiatorType:'fetch'},
    {name:`https://other.example/${streamId}/playlist.html`,initiatorType:'fetch'},
    {name:'https://cdn.example/other/playlist.html',initiatorType:'fetch'},
    {name:`https://cdn.example/${streamId}/master.html`,initiatorType:'img'}
  ];
  try {
    Object.defineProperty(globalThis,'document',{configurable:true,value:{querySelectorAll:selector=>selector==='script[type="application/json"]'?[{textContent:JSON.stringify(config)}]:[]}});
    Object.defineProperty(globalThis,'performance',{configurable:true,value:{getEntriesByType:()=>entries}});
    Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'https://site.example/watch'}});
    delete globalThis.__videoCatcherResourceURLs;delete globalThis.__videoCatcherRequestHistory;
    let found=inspectMediaSource(valid);assert.equal(found.playlistHints.length,1);assert.equal(found.playlistHints[0].url,valid);assert.equal(found.evidence,'player-config-request');
    entries=[];found=inspectMediaSource(valid);assert.equal(found.playlistHints.length,1);assert.equal(found.known,true);
    config.streamId='bad';assert.equal(inspectMediaSource().playlistHints.length,0);
    config.streamId=streamId;config.cdnHosts=['cdn.example.evil'];assert.equal(inspectMediaSource().playlistHints.length,0);
  } finally {for(const [name,descriptor] of originals)if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];}
});
