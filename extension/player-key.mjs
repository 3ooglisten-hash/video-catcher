import {resolveSource,sourceTarget,sourceErrorCode} from './source-routing.mjs';

// Serialized into MAIN only on a request from the bound HLS save document.
// Read only a key already held by the selected player. Do not start an
// additional player-loader request: that loader may follow redirects before
// the extension can inspect the next destination.
export function inspectPlayerKey(rootURL,keyURL,context=null,options=null) {
  let check='cache-miss';
  const fail=code=>({ok:false,code,keyCheck:check,keyMatch:'none'});
  const own=(object,name)=>{try{return object && Object.getOwnPropertyDescriptor(object,name)?.value;}catch{return undefined;}};
  const normalize=value=>typeof value==='string'?value.split('#')[0]:'';
  const same=value=>normalize(value)===normalize(rootURL);
  if(!/^https?:/i.test(rootURL)||!/^https?:/i.test(keyURL))return fail('HLS_PLAYER_KEY_NOT_READY');
  const roots=[document],videos=[];
  for(let r=0;r<roots.length && r<30;r++){
    for(const video of roots[r].querySelectorAll('video')){if(videos.length>=50)break;videos.push(video);}
    let count=0;for(const element of roots[r].querySelectorAll('*')){if(++count>5000)break;if(element.shadowRoot && roots.length<30)roots.push(element.shadowRoot);}
  }
  const keys=[];let matched=false,drm=false;
  const addData=(data,uri,match)=>{
    if(!data){check='key-not-cached';return;}
    if(own(data,'mediaKeySessionContext')){drm=true;return;}
    if(own(data,'method')!=='AES-128' || ![undefined,'identity'].includes(own(data,'keyFormat'))){drm=true;return;}
    if(own(data,'uri')!==uri)return;
    const key=own(data,'key');check='key-unavailable';
    if(!(key instanceof Uint8Array) || key.length!==16)return;
    const copy=[];for(let i=0;i<16;i++)copy.push(key[i]);keys.push({bytes:copy,match});
  };
  const add=(info,uri,match)=>{
    const data=own(info,'decryptdata');if(!data){check='key-not-cached';return;}
    if(own(info,'mediaKeySessionContext') || own(data,'method')!=='AES-128' || ![undefined,'identity'].includes(own(data,'keyFormat'))){drm=true;return;}
    addData(data,uri,match);
  };
  // A refreshed URI is accepted only when stable parameters still match. This
  // comparison never rewrites a URL or starts a request; key bytes must already
  // exist in the selected player's cache and match the exact media fragment.
  const renewedSession=uri=>{
    try{
      const a=new URL(uri),b=new URL(keyURL);
      if(a.href===b.href || a.origin!==b.origin || a.pathname!==b.pathname || !/\/v\/session$/.test(a.pathname) || a.hash!==b.hash)return false;
      if(['v','p','t','e'].some(k=>!a.searchParams.get(k)||!b.searchParams.get(k)))return false;
      const stable=u=>Array.from(u.searchParams).filter(([k])=>k!=='t'&&k!=='e').sort((a,b)=>a[0].localeCompare(b[0])||a[1].localeCompare(b[1]));
      return JSON.stringify(stable(a))===JSON.stringify(stable(b));
    }catch{return false;}
  };
  const fragmentData=frag=>{
    if(!context || !frag)return null;
    const sn=own(frag,'sn');if(sn!=='initSegment' && !Number.isSafeInteger(sn))return null;
    if(String(sn)!==context.sequence)return null;
    let url=own(frag,'_url');
    try{if(!url)url=new URL(own(frag,'relurl'),own(frag,'baseurl')).href;}catch{return null;}
    if(url!==context.url)return null;
    const range=own(frag,'_byteRange');
    if(context.range){if(!Array.isArray(range)||range.length!==2||range[0]!==context.range.start||range[1]!==context.range.end+1)return null;}
    else if(range && (!Array.isArray(range)||range.length))return null;
    const data=own(frag,'_decryptdata') || own(own(frag,'levelkeys'),'identity');if(!data)return null;
    if(own(data,'method')!=='AES-128' || ![undefined,'identity'].includes(own(data,'keyFormat')))return null;
    const iv=own(data,'iv');let hex;
    if(iv instanceof Uint8Array && iv.length===16){hex='';for(let i=0;i<16;i++)hex+=iv[i].toString(16).padStart(2,'0');}
    else if(iv==null && sn!=='initSegment' && sn>=0)hex=BigInt(sn).toString(16).padStart(32,'0');
    if(hex!==context.iv)return null;
    return data;
  };
  for(const video of videos){
    const candidates=[own(own(video,'_l5'),'hls'),own(video,'hls'),own(video,'_hls'),own(video,'hlsInstance'),own(globalThis,'hls'),own(globalThis,'hlsPlayer')];
    for(const hls of new Set(candidates)){
      if(!hls || own(hls,'_media')!==video)continue;
      const levelController=own(hls,'levelController'),levels=own(levelController,'_levels') || own(levelController,'levels');
      const matches=same(own(hls,'url')) || (Array.isArray(levels) && levels.slice(0,100).some(level=>{
        const urls=own(level,'url'),details=own(level,'details');
        return (Array.isArray(urls)?urls.some(same):same(urls)) || same(own(details,'url'));
      }));
      if(!matches)continue;matched=true;
      if(video.mediaKeys || own(own(hls,'config'),'emeEnabled')===true){drm=true;continue;}
      if(video.readyState<2){check='player-not-ready';continue;}
      const loader=own(own(hls,'streamController'),'keyLoader');
      const cache=own(loader,'keyUriToKeyInfo');add(own(cache,keyURL),keyURL,'exact-uri');
      if(!context || !Array.isArray(levels))continue;
      if(!keys.length)check='segment-mismatch';
      let scanned=0;
      for(const level of levels.slice(0,100)){
        const details=own(level,'details'),fragments=own(details,'fragments');if(!Array.isArray(fragments))continue;
        for(let i=0;i<fragments.length && scanned<10000;i++,scanned++){
          const fragment=own(fragments,String(i));
          const frag=context.sequence==='initSegment'?own(fragment,'initSegment'):fragment;
          const data=fragmentData(frag);if(!data)continue;
          const uri=own(data,'uri');
          if(uri!==keyURL && !renewedSession(uri)){check='segment-mismatch';continue;}
          // Prefer the exact selected fragment's already-populated key bytes.
          // Some HLS players retain them on the fragment but no longer index
          // the entry under a refreshed signed key URI in keyUriToKeyInfo.
          const before=keys.length;
          const info=own(cache,uri);
          if(info && own(info,'mediaKeySessionContext')){drm=true;continue;}
          addData(data,uri,'segment-bound');
          if(keys.length===before)add(own(cache,uri),uri,'segment-bound');
        }
      }
    }
  }
  if(!keys.length)return fail(drm?'HLS_DRM_UNSUPPORTED':matched?'HLS_PLAYER_KEY_NOT_READY':'HLS_PLAYER_NOT_MATCHED');
  if(keys.some(key=>key.bytes.some((byte,i)=>byte!==keys[0].bytes[i]))){for(const key of keys)key.bytes.fill(0);return fail('HLS_PLAYER_KEY_AMBIGUOUS');}
  const chosen=keys[0];for(const key of keys.slice(1))key.bytes.fill(0);
  return {ok:true,bytes:chosen.bytes,keyCheck:'ready',keyMatch:chosen.match};
}

export function checkedKeyContext(value){
  if(!value || typeof value.url!=='string' || value.url.length>8192 || !/^https?:\/\//.test(value.url) || !/^[0-9a-f]{32}$/.test(value.iv) || typeof value.sequence!=='string' || !/^(?:initSegment|\d{1,20})$/.test(value.sequence))return null;
  try{if(new URL(value.url).href!==value.url)return null;}catch{return null;}
  const range=value.range;if(range!=null && (!Number.isSafeInteger(range.start)||!Number.isSafeInteger(range.end)||range.start<0||range.end<range.start||!Number.isSafeInteger(range.end+1)))return null;
  return {url:value.url,sequence:value.sequence,iv:value.iv,range:range?{start:range.start,end:range.end}:null};
}

export async function readPlayerKeyForJob(job,keyURL,api=chrome,keyContext=null,{signal,requestId}={}) {
  const resolved=await resolveSource(job,api);
  if(!resolved.ok)return {ok:false,code:resolved.code,sourceDiagnostics:resolved.diagnostics};
  const source=resolved.source;
  if(!source.documentId)return {ok:false,code:'SOURCE_FRAME_GONE'};
  try {
    if(signal?.aborted)return {ok:false,code:'PAGE_CANCELED'};
    const results=await api.scripting.executeScript({target:sourceTarget(source),world:'MAIN',func:inspectPlayerKey,args:[job.url,keyURL,checkedKeyContext(keyContext)]});
    const result=results.find(r=>r.documentId===source.documentId && r.frameId===source.frameId)?.result;
    if(signal?.aborted){result?.bytes?.fill(0);return {ok:false,code:'PAGE_CANCELED'};}
    const [still]=await api.scripting.executeScript({target:sourceTarget(source),func:()=>location.href});
    if(still?.documentId!==source.documentId){result?.bytes?.fill(0);return {ok:false,code:'SOURCE_CHANGED'};}
    const tab=await api.tabs.get(source.tabId);
    if(tab.discarded || tab.pendingUrl){result?.bytes?.fill(0);return {ok:false,code:'SOURCE_CHANGED'};}
    if(job.sourcePageDocumentId){
      const [top]=await api.scripting.executeScript({target:{tabId:source.tabId,frameIds:[0]},func:()=>location.href});
      if(top?.documentId!==job.sourcePageDocumentId){result?.bytes?.fill(0);return {ok:false,code:'SOURCE_CHANGED'};}
    }
    const allowed=['HLS_PLAYER_KEY_NOT_READY','HLS_PLAYER_NOT_MATCHED','HLS_PLAYER_KEY_AMBIGUOUS','HLS_PLAYER_KEY_LOAD_FAILED','HLS_DRM_UNSUPPORTED','SOURCE_CHANGED','HTTP_401','HTTP_403','NETWORK_TIMEOUT','PAGE_CANCELED','HLS_KEY_SIZE','HLS_KEY_RESPONSE_SIZE_LIMIT'];
    const sourceDiagnostics={...resolved.diagnostics,
      playerKeyMatch:['exact-uri','segment-bound','none'].includes(result?.keyMatch)?result.keyMatch:'none',
      playerKeyCheck:['ready','cache-miss','key-not-cached','key-unavailable','player-not-ready','segment-mismatch','loader-failed','loader-canceled'].includes(result?.keyCheck)?result.keyCheck:'cache-miss',
      playerKeyLoad:['loaded','failed','canceled'].includes(result?.keyLoad)?result.keyLoad:'cache'};
    if(!result?.ok)return {ok:false,code:allowed.includes(result?.code)?result.code:'HLS_PLAYER_KEY_NOT_READY',sourceDiagnostics};
    if(!Array.isArray(result.bytes)||result.bytes.length!==16||result.bytes.some(n=>!Number.isInteger(n)||n<0||n>255))return {ok:false,code:'HLS_PLAYER_KEY_NOT_READY'};
    return {ok:true,bytes:result.bytes,sourceDiagnostics};
  }catch(error){return {ok:false,code:signal?.aborted?'PAGE_CANCELED':sourceErrorCode(error)};}
}

// Serialized into MAIN only on a request from the bound HLS save document.
// Status-only companion of inspectPlayerKey: it reports whether a usable key
// for each KEY declaration is visible in the selected player's cache. It never
// reads, copies, or returns key bytes and never starts a loader request. One
// declaration is checked against every segment context the save may ask for:
// the player can retain the exact URL·sequence·range·IV of a later segment of
// the same declaration even when earlier contexts are already gone.
export function inspectPlayerKeyPresence(rootURL, expectedDocumentURL, targets){
  const fail=code=>({ok:false,code});
  const own=(object,name)=>{try{return object && Object.getOwnPropertyDescriptor(object,name)?.value;}catch{return undefined;}};
  const normalize=value=>typeof value==='string'?value.split('#')[0]:'';
  const same=value=>normalize(value)===normalize(rootURL);
  if(!/^https?:/i.test(rootURL))return fail('HLS_PLAYER_KEY_NOT_READY');
  const list=[];
  for(const target of Array.isArray(targets)?targets:[]){
    if(!target || !Number.isSafeInteger(target.keyId) || target.keyId<1)continue;
    const contexts=Array.isArray(target.contexts)?target.contexts:[];
    list.push({keyId:target.keyId,keyURL:typeof target.keyURL==='string'?target.keyURL:'',contexts});
  }
  const states=list.map(target=>({keyId:target.keyId,status:target.contexts.length?'missing':'unverifiable'}));
  if(!list.length)return {ok:true,support:'ok',states};
  // Exact declaration context -> target indexes. The comparison mirrors the
  // interactive key read (URL·sequence·range·IV), so a confirmed declaration
  // means the save-time cache read can find a key for at least one of its
  // segments. URL alone never merges different declarations.
  const entries=new Map();
  for(let index=0;index<list.length;index++){
    for(const context of list[index].contexts){
      if(!context || typeof context.url!=='string' || typeof context.sequence!=='string' || !/^[0-9a-f]{32}$/.test(context.iv || ''))continue;
      const range=context.range;
      if(range!=null && (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)))continue;
      const key=context.url+'\u0000'+context.sequence+'\u0000'+context.iv+'\u0000'+(range?range.start+':'+range.end:'');
      const bucket=entries.get(key);
      if(bucket)bucket.push(index);else entries.set(key,[index]);
    }
  }
  const renewedSession=(uri,keyURL)=>{
    try{
      const a=new URL(uri),b=new URL(keyURL);
      if(a.href===b.href || a.origin!==b.origin || a.pathname!==b.pathname || !/\/v\/session$/.test(a.pathname) || a.hash!==b.hash)return false;
      if(['v','p','t','e'].some(k=>!a.searchParams.get(k)||!b.searchParams.get(k)))return false;
      const stable=u=>Array.from(u.searchParams).filter(([k])=>k!=='t'&&k!=='e').sort((a,b)=>a[0].localeCompare(b[0])||a[1].localeCompare(b[1]));
      return JSON.stringify(stable(a))===JSON.stringify(stable(b));
    }catch{return false;}
  };
  const confirm=(data,index)=>{const key=own(data,'key');if(key instanceof Uint8Array && key.length===16){states[index].status='confirmed';return true;}return false;};
  const usable=(data,uri)=>{
    if(own(data,'mediaKeySessionContext')){drm=true;return false;}
    if(own(data,'method')!=='AES-128' || ![undefined,'identity'].includes(own(data,'keyFormat'))){drm=true;return false;}
    return own(data,'uri')===uri;
  };
  let matched=false,drm=false,nonDrm=false,inspected=false,structure=false;
  const roots=[document],videos=[];
  for(let r=0;r<roots.length && r<30;r++){
    for(const video of roots[r].querySelectorAll('video')){if(videos.length>=50)break;videos.push(video);}
    let count=0;for(const element of roots[r].querySelectorAll('*')){if(++count>5000)break;if(element.shadowRoot && roots.length<30)roots.push(element.shadowRoot);}
  }
  for(const video of videos){
    const candidates=[own(own(video,'_l5'),'hls'),own(video,'hls'),own(video,'_hls'),own(video,'hlsInstance'),own(globalThis,'hls'),own(globalThis,'hlsPlayer')];
    for(const hls of new Set(candidates)){
      if(!hls || own(hls,'_media')!==video)continue;
      const levelController=own(hls,'levelController'),levels=own(levelController,'_levels') || own(levelController,'levels');
      const matches=same(own(hls,'url')) || (Array.isArray(levels) && levels.slice(0,100).some(level=>{
        const urls=own(level,'url'),details=own(level,'details');
        return (Array.isArray(urls)?urls.some(same):same(urls)) || same(own(details,'url'));
      }));
      if(!matches)continue;matched=true;
      if(video.mediaKeys || own(own(hls,'config'),'emeEnabled')===true){drm=true;continue;}
      nonDrm=true;
      if(video.readyState<2)continue;
      inspected=true;
      const loader=own(own(hls,'streamController'),'keyLoader');
      const cache=own(loader,'keyUriToKeyInfo');
      if(cache && typeof cache==='object')structure=true;
      if(!Array.isArray(levels))continue;
      if(levels.length)structure=true;
      let scanned=0;
      for(const level of levels.slice(0,100)){
        const details=own(level,'details'),fragments=own(details,'fragments');if(!Array.isArray(fragments))continue;
        for(let i=0;i<fragments.length && scanned<10000;i++,scanned++){
          const fragment=own(fragments,String(i));
          if(!fragment)continue;
          for(const piece of [fragment,own(fragment,'initSegment')]){
            if(!piece)continue;
            const sn=own(piece,'sn');
            if(sn!=='initSegment' && !Number.isSafeInteger(sn))continue;
            let url=own(piece,'_url');
            try{if(!url)url=new URL(own(piece,'relurl'),own(piece,'baseurl')).href;}catch{continue;}
            if(!url)continue;
            const range=own(piece,'_byteRange');let rangeKey;
            if(Array.isArray(range)&&range.length===2&&Number.isSafeInteger(range[0])&&Number.isSafeInteger(range[1]))rangeKey=range[0]+':'+(range[1]-1);
            else if(!range||(Array.isArray(range)&&range.length===0))rangeKey='';
            else continue;
            const data=own(piece,'_decryptdata') || own(own(piece,'levelkeys'),'identity');
            if(!data)continue;
            if(own(data,'method')!=='AES-128' || ![undefined,'identity'].includes(own(data,'keyFormat')))continue;
            const iv=own(data,'iv');let hex=null;
            if(iv instanceof Uint8Array && iv.length===16){hex='';for(let n=0;n<16;n++)hex+=iv[n].toString(16).padStart(2,'0');}
            else if(iv==null && sn!=='initSegment' && sn>=0)hex=BigInt(sn).toString(16).padStart(32,'0');
            if(hex===null)continue;
            const bucket=entries.get(url+'\u0000'+String(sn)+'\u0000'+hex+'\u0000'+rangeKey);
            if(!bucket)continue;
            const uri=own(data,'uri');
            if(typeof uri!=='string')continue;
            for(const index of bucket){
              if(states[index].status==='confirmed')continue;
              const target=list[index];
              if(uri!==target.keyURL && !renewedSession(uri,target.keyURL))continue;
              const info=own(cache,uri);
              if(info && own(info,'mediaKeySessionContext')){drm=true;continue;}
              if(usable(data,uri) && confirm(data,index))continue;
              const cached=info?own(info,'decryptdata'):undefined;
              if(cached && usable(cached,uri) && confirm(cached,index))continue;
            }
          }
        }
      }
    }
  }
  if(!matched)return {ok:true,support:'unsupported',reason:'player-not-matched',states};
  if(!inspected)return {ok:true,support:'unsupported',reason:nonDrm?'player-not-ready':'drm',states};
  if(!structure)return {ok:true,support:'unsupported',reason:'cache-structure-unavailable',states};
  return {ok:true,support:'ok',states};
}

// Status-only driver for CHECK_PLAYER_KEYS. Mirrors readPlayerKeyForJob's
// source resolution and post-checks, but the targets carry every segment
// context of each KEY declaration and the result contains only per-declaration
// statuses. No key bytes exist anywhere in this path.
export async function checkPlayerKeysForJob(job,targets,api=chrome,{signal,requestId}={}) {
  const resolved=await resolveSource(job,api);
  if(!resolved.ok)return {ok:false,code:resolved.code,sourceDiagnostics:resolved.diagnostics};
  const source=resolved.source;
  if(!source.documentId)return {ok:false,code:'SOURCE_FRAME_GONE'};
  const list=[];
  for(const target of Array.isArray(targets)?targets:[]){
    if(list.length>=12000)break;
    if(!target || !Number.isSafeInteger(target.keyId) || target.keyId<1)continue;
    let keyURL='';
    if(typeof target.keyURL==='string' && target.keyURL.length<=8192){
      try{if(/^https?:\/\//i.test(target.keyURL) && new URL(target.keyURL).href===target.keyURL)keyURL=target.keyURL;}catch{}
    }
    const contexts=[];
    if(keyURL)for(const value of Array.isArray(target.contexts)?target.contexts:[]){
      if(contexts.length>=12000)break;
      const context=checkedKeyContext(value);
      if(context)contexts.push(context);
    }
    list.push({keyId:target.keyId,keyURL,contexts});
  }
  if(!list.length)return {ok:false,code:'HLS_PLAYER_KEY_NOT_READY'};
  try {
    if(signal?.aborted)return {ok:false,code:'PAGE_CANCELED'};
    const results=await api.scripting.executeScript({target:sourceTarget(source),world:'MAIN',func:inspectPlayerKeyPresence,args:[job.url,source.documentURL,list]});
    const result=results.find(r=>r.documentId===source.documentId && r.frameId===source.frameId)?.result;
    if(signal?.aborted)return {ok:false,code:'PAGE_CANCELED'};
    const [still]=await api.scripting.executeScript({target:sourceTarget(source),func:()=>location.href});
    if(still?.documentId!==source.documentId)return {ok:false,code:'SOURCE_CHANGED'};
    const tab=await api.tabs.get(source.tabId);
    if(tab.discarded || tab.pendingUrl)return {ok:false,code:'SOURCE_CHANGED'};
    if(job.sourcePageDocumentId){
      const [top]=await api.scripting.executeScript({target:{tabId:source.tabId,frameIds:[0]},func:()=>location.href});
      if(top?.documentId!==job.sourcePageDocumentId)return {ok:false,code:'SOURCE_CHANGED'};
    }
    const sourceDiagnostics={...resolved.diagnostics};
    if(!result?.ok)return {ok:false,code:result?.code==='SOURCE_CHANGED'?'SOURCE_CHANGED':'SOURCE_SCRIPT_FAILED',sourceDiagnostics};
    const byId=new Map((Array.isArray(result.states)?result.states:[]).map(state=>[state?.keyId,state?.status]));
    const states=list.map(target=>{const status=byId.get(target.keyId);return {keyId:target.keyId,status:status==='confirmed'?'confirmed':status==='unverifiable'?'unverifiable':'missing'};});
    const unsupported=result.support==='unsupported';
    const reason=['player-not-matched','player-not-ready','cache-structure-unavailable','drm'].includes(result.reason)?result.reason:'cache-structure-unavailable';
    return {ok:true,support:unsupported?'unsupported':'ok',reason:unsupported?reason:'',states,sourceDiagnostics};
  }catch(error){return {ok:false,code:signal?.aborted?'PAGE_CANCELED':sourceErrorCode(error)};}
}
