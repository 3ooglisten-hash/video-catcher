import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {buildPlayerKeySnapshotGroups,playerKeySnapshotPosition,summarizePlayerKeySnapshot} from '../extension/player-key-snapshot.mjs';
import {inspectPlayerKeyCache} from '../extension/player-key.mjs';

const keyURL='https://keys.example/v/session?v=1&p=2&t=old&e=old';
const media=(n)=>`https://media.example/segment-${n}.ts`;
const ivFor=n=>BigInt(n).toString(16).padStart(32,'0');
const encrypted=(id,url=keyURL,iv=ivFor(id))=>({id,url,iv});

test('groups by key declaration id, keeps every exact context, and uses cumulative playlist time',()=>{
  const playlist={type:'media',encrypted:true,duration:29,segments:[
    {url:media(1),sequence:'4',duration:12,encryption:encrypted(2)},
    {url:media(2),sequence:'5',duration:5,encryption:encrypted(2)},
    {url:media(3),sequence:'6',duration:12,encryption:encrypted(3)}
  ]};
  const snapshot=buildPlayerKeySnapshotGroups(playlist);
  assert.equal(snapshot.groups.length,2);
  assert.deepEqual(snapshot.groups.map(group=>group.id),[2,3]);
  assert.equal(snapshot.groups[0].contexts.length,2);
  assert.equal(snapshot.groups[1].keyURL,snapshot.groups[0].keyURL,'a repeated URL under a new declaration stays separate');
  assert.equal(snapshot.groups[1].startSeconds,17);
  assert.equal(playerKeySnapshotPosition(snapshot.groups[1].startSeconds,snapshot.duration),'약 59% · 0분 17초 지점 (재생목록 시간 기준)');
});

test('deduplicates repeated references in a declaration but retains distinct byte ranges',()=>{
  const init={url:'https://media.example/init.mp4',sequence:'initSegment',duration:0,range:{start:0,end:15},encryption:encrypted(8)};
  const playlist={type:'media',encrypted:true,duration:10,segments:[
    {url:media(1),sequence:'1',duration:5,encryption:encrypted(8),init},
    {url:media(2),sequence:'2',duration:5,encryption:encrypted(8),init}
  ]};
  const snapshot=buildPlayerKeySnapshotGroups(playlist);
  assert.equal(snapshot.groups.length,1);
  assert.equal(snapshot.groups[0].contexts.length,3);
  assert.equal(snapshot.groups[0].contexts[0].sequence,'initSegment');
  assert.equal(snapshot.groups[0].contexts[0].range.end,15);
});

test('does not request a check for unsupported key origins and reports missing states as unavailable',()=>{
  const snapshot=buildPlayerKeySnapshotGroups({type:'media',encrypted:true,duration:1,segments:[
    {url:media(1),sequence:'1',duration:1,encryption:encrypted(1,'http://keys.example/key')}
  ]});
  assert.equal(snapshot.groups.length,1);
  assert.equal(snapshot.groups[0].supported,false);
  const summary=summarizePlayerKeySnapshot(snapshot.groups,{states:[]});
  assert.deepEqual({confirmed:summary.confirmed,unavailable:summary.unavailable,total:summary.total},{confirmed:0,unavailable:1,total:1});
});

test('unencrypted playlists skip the snapshot and duration formatting is bounded',()=>{
  assert.deepEqual(buildPlayerKeySnapshotGroups({type:'media',encrypted:false,segments:[]}),{groups:[],duration:0});
  assert.equal(playerKeySnapshotPosition(900,600),'약 100% · 15분 00초 지점 (재생목록 시간 기준)');
  assert.equal(playerKeySnapshotPosition(1,0),'');
});

test('MAIN-world inspection confirms exact fragment context without returning key bytes',()=>{
  const oldLocation=Object.getOwnPropertyDescriptor(globalThis,'location');
  const oldDocument=Object.getOwnPropertyDescriptor(globalThis,'document');
  const root='https://media.example/master.m3u8',page='https://site.example/watch/1';
  const context={url:media(42),sequence:'42',range:null,iv:ivFor(42)};
  const bytes=new Uint8Array(16).fill(9);
  const decryptdata={method:'AES-128',keyFormat:'identity',uri:keyURL,iv:Uint8Array.from(context.iv.match(/../g),v=>parseInt(v,16)),key:bytes};
  const fragment={sn:42,_url:context.url,_byteRange:[],_decryptdata:decryptdata};
  const video={readyState:2,mediaKeys:null};
  const cacheEntry={decryptdata};
  const hls={_media:video,url:root,config:{emeEnabled:false},levelController:{_levels:[{url:root,details:{fragments:[fragment]}}]},streamController:{keyLoader:{keyUriToKeyInfo:{[keyURL]:cacheEntry}}}};
  Object.defineProperty(video,'_l5',{value:{hls},configurable:true});
  Object.defineProperty(globalThis,'location',{value:{href:page},configurable:true});
  Object.defineProperty(globalThis,'document',{value:{querySelectorAll(selector){return selector==='video'?[video]:[];}},configurable:true});
  try{
    const serialized=runInNewContext(`(${inspectPlayerKeyCache.toString()})`,{URL,Uint8Array,BigInt,JSON,Map,Array,Number,Object,document:globalThis.document,location:globalThis.location});
    const result=JSON.parse(JSON.stringify(serialized(root,[{id:1,keyURL,startSeconds:0,supported:true,truncated:false,contexts:[context]}])));
    assert.deepEqual(result,{states:[{id:1,state:'confirmed'}]});
    assert.equal(JSON.stringify(result).includes('9'),false,'key bytes do not occur in the response');
    const mismatch=JSON.parse(JSON.stringify(serialized(root,[{id:1,keyURL,startSeconds:0,supported:true,truncated:false,contexts:[{...context,sequence:'43'}]}])));
    assert.equal(mismatch.states[0].state,'unconfirmed');
    globalThis.location.href='https://site.example/watch/new-route';
    const sameDocumentRoute=JSON.parse(JSON.stringify(serialized(root,[{id:1,keyURL,startSeconds:0,supported:true,truncated:false,contexts:[context]}])));
    assert.deepEqual(sameDocumentRoute,{states:[{id:1,state:'confirmed'}]},'the caller binds the browser document ID; an in-document URL change is not a new document');
    assert.equal(Object.hasOwn(sameDocumentRoute,'bytes'),false);
  }finally{
    if(oldLocation)Object.defineProperty(globalThis,'location',oldLocation);else delete globalThis.location;
    if(oldDocument)Object.defineProperty(globalThis,'document',oldDocument);else delete globalThis.document;
  }
});

test('unsupported player internals are unavailable rather than a false cache miss',()=>{
  const oldLocation=Object.getOwnPropertyDescriptor(globalThis,'location');
  const oldDocument=Object.getOwnPropertyDescriptor(globalThis,'document');
  const page='https://site.example/watch/1',video={readyState:2};
  Object.defineProperty(video,'_l5',{value:{hls:{_media:video,url:'https://media.example/master.m3u8',levelController:{_levels:[]}}},configurable:true});
  Object.defineProperty(globalThis,'location',{value:{href:page},configurable:true});
  Object.defineProperty(globalThis,'document',{value:{querySelectorAll(selector){return selector==='video'?[video]:[];}},configurable:true});
  try{
    const serialized=runInNewContext(`(${inspectPlayerKeyCache.toString()})`,{URL,Uint8Array,BigInt,JSON,Map,Array,Number,Object,document:globalThis.document,location:globalThis.location});
    const result=serialized('https://media.example/master.m3u8',[{id:5,keyURL,startSeconds:0,supported:true,truncated:false,contexts:[{url:media(1),sequence:'1',range:null,iv:ivFor(1)}]}]);
    assert.equal(result.states[0].state,'unavailable');
  }finally{
    if(oldLocation)Object.defineProperty(globalThis,'location',oldLocation);else delete globalThis.location;
    if(oldDocument)Object.defineProperty(globalThis,'document',oldDocument);else delete globalThis.document;
  }
});
