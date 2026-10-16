import {hlsError} from './hls-errors.mjs';
import {pageError} from './hls-page-fetch.mjs';
import {checkedKeyContext} from './player-key.mjs';

export const PLAYER_KEY_CACHE_WAIT_MS=30_000;
export const PLAYER_KEY_CACHE_POLL_MS=1_000;
export const STAGED_PLAYER_KEY_TTL_MS=10*60_000;

// Resolve only the failed media segment's already-declared player key context.
// This is used by the explicit cache recheck button and never fetches key URLs.
export function failedSegmentKeyContext(playlist,index){
 if(!Number.isSafeInteger(index)||index<1)return null;
 if(index===1&&playlist?.init?.encryption)return null;
 const segment=playlist?.segments?.[index-1],key=segment?.encryption;
 if(!segment||!key||!Number.isSafeInteger(key.id)||key.id<1||typeof key.url!=='string'||typeof segment.url!=='string'||typeof segment.sequence!=='string'||typeof key.iv!=='string')return null;
 return {keyURL:key.url,keyId:key.id,keyContext:{url:segment.url,sequence:segment.sequence,range:segment.range||null,iv:key.iv}};
}

const transientCacheStates=new Set(['cache-miss','key-not-cached','key-unavailable','player-not-ready','segment-mismatch']);
const noKeyMessage='원본 플레이어가 이 구간의 AES 키를 아직 준비하지 않았습니다. 원본 페이지에서 해당 구간까지 재생한 뒤 다시 저장해 주세요. 보안을 위해 확장은 플레이어 키 주소로 별도 요청을 시작하지 않습니다.';

function wait(ms,signal){
 return new Promise((resolve,reject)=>{
  signal?.throwIfAborted();
  let timer;
  const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);};
  const done=()=>{cleanup();resolve();};
  const abort=()=>{cleanup();reject(signal.reason || new DOMException('취소','AbortError'));};
  timer=setTimeout(done,ms);
  signal?.addEventListener('abort',abort,{once:true});
  if(signal?.aborted)abort();
 });
}

function keyFailure(result){
 const code=result?.code;
 const failures={HLS_PLAYER_KEY_LOAD_FAILED:'원본 플레이어의 키 요청에 실패했습니다. 원본 페이지의 재생 상태를 확인해 주세요.',HTTP_401:'키 서버가 인증을 요구했습니다. 원본 페이지에서 다시 재생한 뒤 새 저장 작업을 시작해 주세요.',HTTP_403:'키 서버가 요청을 거부했습니다. 원본 페이지에서 다시 재생한 뒤 새 저장 작업을 시작해 주세요.',NETWORK_TIMEOUT:'원본 플레이어의 키 확인 시간이 초과되었습니다.',HLS_KEY_SIZE:'원본 플레이어가 올바른 AES 키를 반환하지 않았습니다.',HLS_KEY_RESPONSE_SIZE_LIMIT:'플레이어의 키 응답이 제한을 초과했습니다.'};
 if(failures[code])return hlsError(code,failures[code],{stage:'key-fetch',...(/^HTTP_/.test(code)?{httpStatus:Number(code.slice(5))}:{})});
 const messages={HLS_PLAYER_KEY_NOT_READY:noKeyMessage,HLS_PLAYER_NOT_MATCHED:'선택한 영상과 일치하는 원본 플레이어를 찾지 못했습니다. 원본 페이지에서 확장을 다시 열어 영상을 선택해 주세요.',HLS_PLAYER_KEY_AMBIGUOUS:'같은 영상 주소에 서로 다른 키가 발견되었습니다. 다른 플레이어를 닫고 다시 선택해 주세요.',HLS_DRM_UNSUPPORTED:'DRM 키를 사용하는 플레이어입니다. 이 확장에서는 저장을 지원하지 않습니다.'};
 if(messages[code])return hlsError(code,messages[code],{stage:'key-fetch'});
 return pageError(code);
}

export function createPlayerKeyRequest(jobId,{onSource=()=>{},onWait=()=>{},cacheWaitMs=PLAYER_KEY_CACHE_WAIT_MS,pollIntervalMs=PLAYER_KEY_CACHE_POLL_MS,stagedKeyTtlMs=STAGED_PLAYER_KEY_TTL_MS}={}) {
 const waitBudget=Math.min(PLAYER_KEY_CACHE_WAIT_MS,Math.max(0,Number.isFinite(cacheWaitMs)?cacheWaitMs:PLAYER_KEY_CACHE_WAIT_MS));
 const pollInterval=Math.max(100,Math.min(PLAYER_KEY_CACHE_POLL_MS,Number.isFinite(pollIntervalMs)?pollIntervalMs:PLAYER_KEY_CACHE_POLL_MS));
 const stagedTtl=Math.max(1,Math.min(STAGED_PLAYER_KEY_TTL_MS,Number.isFinite(stagedKeyTtlMs)?stagedKeyTtlMs:STAGED_PLAYER_KEY_TTL_MS));
 let stagedKey=null,stagedTimer;
 const clearStagedKey=()=>{clearTimeout(stagedTimer);stagedTimer=undefined;stagedKey=null;};
 const stageVerifiedKey=async(url,keyId,keyContext,bytes)=>{
  clearStagedKey();
  const context=checkedKeyContext(keyContext);
  let parsed;
  try{parsed=new URL(url);}catch{return false;}
  if(parsed.protocol!=='https:'||parsed.href!==url||!Number.isSafeInteger(keyId)||keyId<1||!context||!bytes||bytes.length!==16||![...bytes].every(value=>Number.isInteger(value)&&value>=0&&value<=255))return false;
  try{
   const cryptoKey=await globalThis.crypto?.subtle?.importKey('raw',bytes,{name:'AES-CBC'},false,['decrypt']);
   if(!cryptoKey || cryptoKey.extractable!==false || cryptoKey.algorithm?.name!=='AES-CBC')return false;
   // The key was read from the player's cache only after an exact segment
   // match. HLS defines one KEY declaration for the following playlist
   // segments, so a restart may consume that key at an earlier segment in
   // the same declaration. A later KEY tag always has a new id and cannot use it.
   stagedKey={url,keyId,cryptoKey,expiresAt:Date.now()+stagedTtl};
   stagedTimer=setTimeout(clearStagedKey,stagedTtl);
   return true;
  }catch{return false;}
 };
 const takeStagedCryptoKey=(url,keyId)=>{
  if(!stagedKey)return null;
  if(Date.now()>=stagedKey.expiresAt){clearStagedKey();return null;}
  if(url!==stagedKey.url||keyId!==stagedKey.keyId)return null;
  const cryptoKey=stagedKey.cryptoKey;clearStagedKey();return cryptoKey;
 };
 const request=async(url,{signal,keyContext}={})=>{
  signal?.throwIfAborted();
  const now=()=>globalThis.performance?.now?.() ?? Date.now();
  const deadline=now()+waitBudget;
  let didWait=false;
  const reportWait=(state,details={})=>{try{onWait({state,maxWaitMs:waitBudget,...details});}catch{}};
  const timedOut=()=>hlsError('HLS_PLAYER_KEY_NOT_READY',`원본 플레이어 메모리 캐시에서 AES 키를 최대 ${Math.ceil(waitBudget/1000)}초 동안 확인하지 못했습니다. 원본 페이지에서 해당 구간을 재생한 뒤 다시 저장해 주세요. 보안을 위해 확장은 플레이어 키 주소로 별도 요청을 시작하지 않습니다.`,{stage:'key-fetch'});
  const readOnce=async timeoutMs=>{
   const requestId=crypto.randomUUID();let timer,onAbort,expired=false;
   const cancel=()=>{void chrome.runtime.sendMessage({type:'CANCEL_PLAYER_KEY',jobId,requestId}).catch(()=>{});};
   const read=(async()=>{
    let result;
    try {result=await chrome.runtime.sendMessage({type:'READ_PLAYER_KEY',jobId,url,keyContext,requestId});}
    catch {throw pageError('SOURCE_BRIDGE_FAILED');}
    if(expired || signal?.aborted){result?.bytes?.fill(0);signal?.throwIfAborted();throw hlsError('NETWORK_TIMEOUT','플레이어 키 확인 시간이 초과되었습니다.',{stage:'key-fetch'});}
    return result;
   })();
   const stop=new Promise((_,reject)=>{
    onAbort=()=>{expired=true;cancel();reject(signal.reason || new DOMException('취소','AbortError'));};
    signal?.addEventListener('abort',onAbort,{once:true});
    timer=setTimeout(()=>{expired=true;cancel();reject(hlsError('NETWORK_TIMEOUT','플레이어 키 확인 시간이 초과되었습니다.',{stage:'key-fetch'}));},timeoutMs);
   });
   try{return await Promise.race([read,stop]);}
   finally{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);}
  };
  while(true){
   signal?.throwIfAborted();
   const timeBeforeRead=deadline-now();
   if(didWait && timeBeforeRead<=0){reportWait('timed-out');throw timedOut();}
   const remaining=Math.max(1,timeBeforeRead);
   let result;
   try{result=await readOnce(Math.min(15_000,remaining));}
   catch(error){if(didWait)reportWait('stopped');throw error;}
   if(signal?.aborted){result?.bytes?.fill?.(0);signal.throwIfAborted();}
   if(result?.sourceDiagnostics)onSource(result.sourceDiagnostics);
   if(result?.ok){
    if(!Array.isArray(result.bytes)||result.bytes.length!==16||result.bytes.some(n=>!Number.isInteger(n)||n<0||n>255)){
     result.bytes?.fill?.(0);
     if(didWait)reportWait('stopped');
     throw hlsError('HLS_PLAYER_KEY_NOT_READY','원본 플레이어에서 사용할 수 있는 AES 키를 확인하지 못했습니다.',{stage:'key-fetch'});
    }
    const key=Uint8Array.from(result.bytes);result.bytes.fill(0);key.keySource='player-cache';
    if(didWait)reportWait('ready');
    return key;
   }
   const check=result?.sourceDiagnostics?.playerKeyCheck;
   const canStillAppear=result?.code==='HLS_PLAYER_KEY_NOT_READY' && transientCacheStates.has(check);
   if(!canStillAppear){if(didWait)reportWait('stopped');throw keyFailure(result);}
   if(!didWait){didWait=true;reportWait('waiting',{sourcePlayingCount:result?.sourceDiagnostics?.sourcePlayingCount});}
   const timeLeft=deadline-now();
   if(timeLeft<=0){reportWait('timed-out');throw timedOut();}
   try{await wait(Math.min(pollInterval,timeLeft),signal);}
   catch(error){if(didWait)reportWait('stopped');throw error;}
  }
 };
 request.stageVerifiedKey=stageVerifiedKey;
 request.takeStagedCryptoKey=takeStagedCryptoKey;
 request.clearStagedKey=clearStagedKey;
 return request;
}
