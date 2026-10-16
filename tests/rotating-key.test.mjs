import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {inspectPlayerKey,checkedKeyContext} from '../extension/player-key.mjs';
import {parsePlaylist,assemble} from '../extension/hls-core.mjs';
import {createHlsFetch} from '../extension/hls-request.mjs';
import {diagnostic} from '../extension/download-utils.mjs';
import {createCipheriv} from 'node:crypto';

function fixture(change=''){
 const c=vm.createContext({URL});vm.runInContext(`
 const root='https://fixture.example.com/list.m3u8',oldKey='https://fixture.example.com/v/session?v=1&p=video&t=old&e=old',keyURL='https://fixture.example.com/v/session?v=1&p=video&t=new&e=new';
 globalThis.location={href:'https://fixture.example.com/player'};
 const data={method:'AES-128',keyFormat:'identity',uri:oldKey,key:new Uint8Array(16).fill(7),iv:new Uint8Array(16)};
 const frag={sn:0,_url:'https://fixture.example.com/a.ts?token=exact',_byteRange:null,_decryptdata:data};
 const info={decryptdata:data,mediaKeySessionContext:null};
 const video={readyState:4,mediaKeys:null};
 const hls={_media:video,url:root,config:{emeEnabled:false},streamController:{keyLoader:{keyUriToKeyInfo:{[oldKey]:info}}},levelController:{_levels:[{url:[root],details:{url:root,fragments:[frag]}}]}};
 video._l5={hls};globalThis.document={querySelectorAll:s=>s==='video'?[video]:[]};
 const context={url:frag._url,sequence:'0',range:null,iv:'00000000000000000000000000000000'};
 const inspect=${inspectPlayerKey.toString()};${change}`,c);return c;
}
const run=c=>JSON.parse(JSON.stringify(vm.runInContext('inspect(root,keyURL,context)',c)));
test('renewed session tokens recover an existing key only through the identical encrypted fragment',()=>{
 const c=fixture();assert.equal(vm.runInContext('inspect(root,keyURL).ok',c),false);
 const result=run(c);assert.equal(result.ok,true);assert.equal(result.keyMatch,'segment-bound');assert.deepEqual(result.bytes,Array(16).fill(7));
 assert.equal(vm.runInContext('data.key[0]',c),7);
 for(const change of ["frag._url=null;frag.baseurl=root;frag.relurl='a.ts?token=exact'",'data.iv=null',"frag._decryptdata=null;frag.levelkeys={identity:data}"]){assert.equal(run(fixture(change)).ok,true,change);}
});
test('renewed tokens never loosen segment, sequence, IV, byte-range or stable key parameters',()=>{
 for(const change of ["context.url='https://fixture.example.com/a.ts?token=different'","context.sequence='1'","context.iv='00000000000000000000000000000001'","context.range={start:0,end:187}","frag._byteRange=[0,188]","data.uri=oldKey.replace('p=video','p=other')","data.uri=oldKey.replace('v=1','v=2')","data.uri=oldKey.replace('fixture.example.com','other.test')","data.uri=oldKey.replace('/v/session','/other/session')","data.uri=oldKey+'&unexpected=1'","delete data.key","info.mediaKeySessionContext={}","data.method='SAMPLE-AES'","data.keyFormat='com.apple.streamingkeydelivery'",'hls.config.emeEnabled=true'])assert.equal(run(fixture(change)).ok,false,change);
 assert.equal(run(fixture('context.range={start:188,end:375};frag._byteRange=[188,376]')).ok,true);
});
test('initialization fragments require matching explicit IV and duplicate keys cannot conflict',()=>{
 assert.equal(run(fixture("frag.sn='initSegment';context.sequence='initSegment';hls.levelController._levels[0].details.fragments=[{initSegment:frag}]")).ok,true);
 assert.equal(run(fixture("frag.sn='initSegment';context.sequence='initSegment';data.iv=null;hls.levelController._levels[0].details.fragments=[{initSegment:frag}]")).ok,false);
 const c=fixture("const uri2=oldKey.replace('t=old','t=other');const data2={...data,uri:uri2,key:new Uint8Array(16).fill(8)};hls.levelController._levels[0].details.fragments.push({...frag,_decryptdata:data2});hls.streamController.keyLoader.keyUriToKeyInfo[uri2]={decryptdata:data2};");
 assert.equal(run(c).code,'HLS_PLAYER_KEY_AMBIGUOUS');
});
test('fragment lookup never invokes key or fragment accessors and metadata is bounded',()=>{
 const c=fixture("globalThis.calls=0;Object.defineProperty(frag,'_decryptdata',{get(){calls++;throw Error('not allowed')}});");assert.equal(run(c).ok,false);assert.equal(vm.runInContext('calls',c),0);
 const valid={url:'https://fixture.example.com/a.ts',sequence:'0',iv:'00'.repeat(16),range:null};assert.deepEqual(checkedKeyContext({...valid,key:'private'}),valid);
 for(const extra of [{url:'data:foo'},{sequence:0},{sequence:'-1'},{iv:'0x1'},{range:{start:0,end:Number.MAX_SAFE_INTEGER}},{range:{start:2,end:1}}])assert.equal(checkedKeyContext({...valid,...extra}),null);
});
test('buffer assembly forwards the encrypted piece identity to key recovery and saves original bytes',async()=>{
 const key=Buffer.alloc(16,7),iv=Buffer.alloc(16),plain=Buffer.alloc(188*3);for(let i=0;i<plain.length;i+=188)plain[i]=0x47;
 const cipher=createCipheriv('aes-128-cbc',key,iv),encrypted=Buffer.concat([cipher.update(plain),cipher.final()]);
 const playlist=parsePlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI="/v/session?v=1&p=video&t=new&e=new"\n#EXTINF:2,\na.ts?token=exact\n#EXT-X-ENDLIST','https://fixture.example.com/list.m3u8');
 const envelope={bytecode_cipher:'synthetic',bytecode_nonce:'synthetic',session_seed:'synthetic',encrypted_key:'synthetic',version:5,key_length:16};let seen;
 const fetchImpl=createHlsFetch({directFetch:async url=>url.includes('/v/session')?new Response(JSON.stringify(envelope)):new Response(encrypted),playerKey:async(url,{keyContext})=>{seen=keyContext;return new Uint8Array(key);}});
 const blob=await assemble(playlist,{fetchImpl});assert.deepEqual(Buffer.from(await blob.arrayBuffer()),plain);
 assert.deepEqual(seen,{url:'https://fixture.example.com/a.ts?token=exact',sequence:'0',range:null,iv:'00'.repeat(16)});
});
test('lookup diagnostics exclude segment context, token and IV values',()=>{
 const old=globalThis.chrome;globalThis.chrome={runtime:{getManifest:()=>({version:'1.14.0'})}};
 try{const raw=diagnostic({kind:'hls'},'','hls-buffer',{playerKeyMatch:'segment-bound',playerKeyCheck:'ready',keyContext:{url:'https://fixture.example.com/secret',iv:'01'.repeat(16)}}),d=JSON.parse(raw);assert.equal(d.playerKeyMatch,'segment-bound');assert.equal(d.playerKeyCheck,'ready');assert.ok(!raw.includes('secret'));assert.ok(!raw.includes('010101'));const bad=JSON.parse(diagnostic({},'','',{playerKeyMatch:'https://secret',playerKeyCheck:'key-data'}));assert.equal(bad.playerKeyMatch,undefined);assert.equal(bad.playerKeyCheck,undefined);}finally{globalThis.chrome=old;}
});
