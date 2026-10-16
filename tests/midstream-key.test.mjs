import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {inspectPlayerKey} from '../extension/player-key.mjs';

function fixture(change=''){
 const c=vm.createContext({URL,EventTarget,Event,setTimeout,clearTimeout});
 vm.runInContext(`
 const root='https://fixture.example.com/list.m3u8',oldKey='https://fixture.example.com/v/session?v=1&p=2&t=old&e=old',keyURL='https://fixture.example.com/v/session?v=1&p=2&t=new&e=new';
 globalThis.location={href:'https://fixture.example.com/player'};
 const data={method:'AES-128',keyFormat:'identity',uri:oldKey,key:null,iv:null};
 const frag={sn:113,_url:'https://fixture.example.com/113.ts',_byteRange:null,_decryptdata:null,levelkeys:{identity:data}};
 const video={readyState:4,mediaKeys:null};globalThis.loaderCalls=0;
 class Loader{load(){loaderCalls++;}}
 const hls={_media:video,url:root,config:{emeEnabled:false,loader:Loader},streamController:{keyLoader:{keyUriToKeyInfo:{}}},levelController:{_levels:[{url:[root],details:{fragments:[frag]}}]}};
 video._l5={hls};globalThis.document=new EventTarget();document.querySelectorAll=s=>s==='video'?[video]:[];
 const context={url:frag._url,sequence:'113',range:null,iv:'00000000000000000000000000000071'};
 const inspect=${inspectPlayerKey.toString()};${change}`,c);
 return c;
}
const run=c=>vm.runInContext('inspect(root,keyURL,context,{loadMissing:true})',c);

test('segment-bound key already in the player cache is read without starting a request',()=>{
 const c=fixture('data.key=new Uint8Array(16).fill(5);hls.streamController.keyLoader.keyUriToKeyInfo[oldKey]={decryptdata:data,mediaKeySessionContext:null};');
 const result=run(c);
 assert.equal(result.ok,true);assert.equal(result.keyMatch,'segment-bound');assert.deepEqual(Array.from(result.bytes),Array(16).fill(5));
 assert.equal(vm.runInContext('loaderCalls',c),0);
});

test('missing midstream key fails closed without invoking the player loader',()=>{
 const c=fixture(),result=run(c);
 assert.equal(result.ok,false);assert.equal(result.code,'HLS_PLAYER_KEY_NOT_READY');assert.equal(result.keyMatch,'none');
 assert.equal(vm.runInContext('loaderCalls',c),0);
 assert.equal(vm.runInContext('Object.keys(hls.streamController.keyLoader.keyUriToKeyInfo).length',c),0);
});

test('mismatched fragments and DRM never read or request a key',()=>{
 for(const change of ["context.url+='?other=1'","context.iv='00'.repeat(16)","data.uri=oldKey.replace('p=2','p=3')",'hls.config.emeEnabled=true','video.mediaKeys={}',"data.method='SAMPLE-AES'"]){
  const c=fixture(change),result=run(c);assert.equal(result.ok,false,change);assert.equal(vm.runInContext('loaderCalls',c),0,change);
 }
});
