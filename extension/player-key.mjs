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

// MAIN-world snapshot for the explicit pre-save check. It reports only
// declaration ids and cache states; raw key bytes never leave this function.
export function inspectPlayerKeyCache(rootURL,groups){
  const states=(Array.isArray(groups)?groups:[]).map(group=>({id:group.id,state:'unavailable'}));
  const byId=new Map(states.map(item=>[item.id,item]));
  const own=(object,name)=>{try{return object&&Object.getOwnPropertyDescriptor(object,name)?.value;}catch{return undefined;}};
  const normalize=value=>typeof value==='string'?value.split('#')[0]:'';
  const same=value=>normalize(value)===normalize(rootURL);
  const groupsByContext=new Map();
  for(const group of Array.isArray(groups)?groups:[]){
    const state=byId.get(group.id);
    if(!state||group.supported!==true||!Array.isArray(group.contexts)||!group.contexts.length)continue;
    for(const value of group.contexts){
      if(!value||typeof value.url!=='string'||value.url.length>8192||!/^https?:\/\//.test(value.url)||!/^[0-9a-f]{32}$/.test(value.iv)||typeof value.sequence!=='string'||!/^(?:initSegment|\d{1,20})$/.test(value.sequence))continue;
      let parsed;try{parsed=new URL(value.url);}catch{continue;}if(parsed.href!==value.url||parsed.username||parsed.password)continue;
      const range=value.range;if(range!=null&&(!Number.isSafeInteger(range.start)||!Number.isSafeInteger(range.end)||range.start<0||range.end<range.start||!Number.isSafeInteger(range.end+1)))continue;
      const context={url:value.url,sequence:value.sequence,range:range?{start:range.start,end:range.end}:null,iv:value.iv};
      const key=JSON.stringify([context.url,context.sequence,context.range?.start??null,context.range?.end??null,context.iv]);
      let list=groupsByContext.get(key);if(!list){list=[];groupsByContext.set(key,list);}list.push(group);
    }
  }
  const roots=[document],videos=[];
  for(let r=0;r<roots.length&&r<30;r++){
    for(const video of roots[r].querySelectorAll('video')){if(videos.length>=50)break;videos.push(video);}
    let count=0;for(const element of roots[r].querySelectorAll('*')){if(++count>5000)break;if(element.shadowRoot&&roots.length<30)roots.push(element.shadowRoot);}
  }
  const keyAvailable=data=>{
    if(!data||own(data,'mediaKeySessionContext')||own(data,'method')!=='AES-128'||![undefined,'identity'].includes(own(data,'keyFormat')))return false;
    const key=own(data,'key');return key instanceof Uint8Array&&key.length===16;
  };
  const renewedSession=(uri,keyURL)=>{
    try{
      const a=new URL(uri),b=new URL(keyURL);
      if(a.href===b.href||a.origin!==b.origin||a.pathname!==b.pathname||!/\/v\/session$/.test(a.pathname)||a.hash!==b.hash)return false;
      if(['v','p','t','e'].some(k=>!a.searchParams.get(k)||!b.searchParams.get(k)))return false;
      const stable=u=>Array.from(u.searchParams).filter(([k])=>k!=='t'&&k!=='e').sort((x,y)=>x[0].localeCompare(y[0])||x[1].localeCompare(y[1]));
      return JSON.stringify(stable(a))===JSON.stringify(stable(b));
    }catch{return false;}
  };
  let matched=false,scannable=false,drm=false,scanLimited=false;
  for(const video of videos){
    const candidates=[own(own(video,'_l5'),'hls'),own(video,'hls'),own(video,'_hls'),own(video,'hlsInstance'),own(globalThis,'hls'),own(globalThis,'hlsPlayer')];
    for(const hls of new Set(candidates)){
      if(!hls||own(hls,'_media')!==video)continue;
      const levelController=own(hls,'levelController'),levels=own(levelController,'_levels')||own(levelController,'levels');
      const matches=same(own(hls,'url'))||(Array.isArray(levels)&&levels.slice(0,100).some(level=>{
        const urls=own(level,'url'),details=own(level,'details');
        return (Array.isArray(urls)?urls.some(same):same(urls))||same(own(details,'url'));
      }));
      if(!matches)continue;
      matched=true;
      if(own(video,'mediaKeys')||own(own(hls,'config'),'emeEnabled')===true){drm=true;continue;}
      const loader=own(own(hls,'streamController'),'keyLoader'),cache=own(loader,'keyUriToKeyInfo');
      if(!Array.isArray(levels)||!levels.some(level=>Array.isArray(own(own(level,'details'),'fragments'))))continue;
      scannable=true;
      let scanned=0;
      const scanLevels=levels.slice(0,100);
      for(let levelIndex=0;levelIndex<scanLevels.length;levelIndex++){
        if(scanned>=10000){scanLimited=true;break;}
        const level=scanLevels[levelIndex];
        const fragments=own(own(level,'details'),'fragments');if(!Array.isArray(fragments))continue;
        for(let i=0;i<fragments.length&&scanned<10000;i++,scanned++){
          const fragment=own(fragments,String(i));if(!fragment)continue;
          const sn=own(fragment,'sn');if(sn!=='initSegment'&&!Number.isSafeInteger(sn))continue;
          const sequence=String(sn);let url=own(fragment,'_url');
          try{if(!url)url=new URL(own(fragment,'relurl'),own(fragment,'baseurl')).href;}catch{continue;}
          const range=own(fragment,'_byteRange');
          if(range&&(!Array.isArray(range)||(range.length!==0&&(range.length!==2||!Number.isSafeInteger(range[0])||!Number.isSafeInteger(range[1])))))continue;
          const data=own(fragment,'_decryptdata')||own(own(fragment,'levelkeys'),'identity');
          if(!data||own(data,'mediaKeySessionContext')||own(data,'method')!=='AES-128'||![undefined,'identity'].includes(own(data,'keyFormat')))continue;
          const iv=own(data,'iv');let ivHex;
          if(iv instanceof Uint8Array&&iv.length===16){ivHex='';for(let j=0;j<16;j++)ivHex+=iv[j].toString(16).padStart(2,'0');}
          else if(iv==null&&sn!=='initSegment'&&sn>=0)ivHex=BigInt(sn).toString(16).padStart(32,'0');
          if(!ivHex)continue;
          const exactRange=range?.length===2?{start:range[0],end:range[1]-1}:null;
          const contextKey=JSON.stringify([url,sequence,exactRange?.start??null,exactRange?.end??null,ivHex]);
          const matchingGroups=groupsByContext.get(contextKey);if(!matchingGroups)continue;
          const uri=own(data,'uri');if(typeof uri!=='string')continue;
          const cacheInfo=own(cache,uri),cachedData=own(cacheInfo,'decryptdata')||cacheInfo;
          const hasCachedKey=keyAvailable(data)||keyAvailable(cachedData);
          if(!hasCachedKey)continue;
          for(const group of matchingGroups){
            if(uri===group.keyURL||renewedSession(uri,group.keyURL))byId.get(group.id).state='confirmed';
          }
        }
        if(scanned>=10000&&(fragments.length>10000||levelIndex<scanLevels.length-1))scanLimited=true;
      }
    }
  }
  if(!matched||!scannable||drm){for(const state of states)if(state.state!=='confirmed')state.state='unavailable';}
  else for(const group of Array.isArray(groups)?groups:[]){
    const state=byId.get(group.id);if(state.state==='confirmed')continue;
    state.state=group.supported===true&&!group.truncated&&!scanLimited&&Array.isArray(group.contexts)&&group.contexts.length?'unconfirmed':'unavailable';
  }
  return {states};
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
    const [still]=await api.scripting.executeScript({target:sourceTarget(source),func:()=>null});
    if(still?.documentId!==source.documentId){result?.bytes?.fill(0);return {ok:false,code:'SOURCE_CHANGED'};}
    const tab=await api.tabs.get(source.tabId);
    if(tab.discarded || tab.pendingUrl){result?.bytes?.fill(0);return {ok:false,code:'SOURCE_CHANGED'};}
    if(job.sourcePageDocumentId){
      const [top]=await api.scripting.executeScript({target:{tabId:source.tabId,frameIds:[0]},func:()=>null});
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
