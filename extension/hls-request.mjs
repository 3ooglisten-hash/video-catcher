import {checkedResponse,idleNetwork} from './response-check.mjs';
import {hlsError} from './hls-errors.mjs';
import {checkedKeyResponse} from './hls-key-response.mjs';
import {assertNoRedirectResponse,assertRequestTarget,extensionFetchOptions} from './network-security.mjs';

export function createHlsFetch({directFetch=fetch,pageFetch,playerKey,getMode=()=> 'extension',allowHttp=()=>false,allowedOrigins=()=>undefined,onPageRequest=()=>{},onKeyRecovery=()=>{}}={}){
  const attempt=async(fetchImpl,url,options)=>{
    const policy={allowHttp:!!allowHttp(),allowedOrigins:allowedOrigins(),purpose:options.mediaStage==='key-fetch'?'key':'media'};
    assertRequestTarget(url,policy);
    const network=idleNetwork(options.signal);let response;
    try{
      const mode=fetchImpl===pageFetch?'original-page':'extension';
      const outgoing=mode==='original-page'?{...options,credentials:'same-origin',signal:network.signal}:
        fetchImpl===directFetch && directFetch===globalThis.fetch?extensionFetchOptions(url,options,undefined,policy):
        {...options,credentials:'omit',redirect:'manual',signal:network.signal};
      if(mode==='original-page')onPageRequest();
      response=await network.wait(()=>fetchImpl(url,{...outgoing,signal:network.signal}));
      assertNoRedirectResponse(response);
    }finally{network.dispose();}
    if([401,403].includes(response.status)){
      await response.body?.cancel().catch(()=>{});
      throw hlsError(`HTTP_${response.status}`,'서버가 영상 요청을 거부했습니다. 로그인 상태를 확인하거나 원본 페이지 경로를 직접 선택해 다시 시도해 주세요.',{httpStatus:response.status});
    }
    if(options.mediaEncrypted)return response;
    if(options.mediaStage==='key-fetch'){
      try{return await checkedKeyResponse(response,{signal:options.signal});}
      catch(error){
        if(error.code!=='HLS_KEY_ENVELOPE' || !playerKey || options.signal?.aborted)throw error;
        const details={keyResponseFormat:'encrypted-envelope',keyRecovery:'started'};onKeyRecovery(details);
        let bytes;
        try{
          bytes=await playerKey(url,{signal:options.signal,keyContext:options.keyContext});options.signal?.throwIfAborted();
          if(!(bytes instanceof Uint8Array)||bytes.length!==16)throw hlsError('HLS_PLAYER_KEY_NOT_READY','원본 플레이어의 AES 키를 확인하지 못했습니다.');
          const result=new Response(bytes,{status:200,headers:{'content-type':'application/octet-stream','content-length':'16'}});
          Object.defineProperty(result,'url',{value:response.url || url});onKeyRecovery({...details,keyRecovery:'success',keySource:'player-cache'});return result;
        }catch(failure){onKeyRecovery({...details,keyRecovery:'failed'});throw Object.assign(failure,{stage:'key-fetch',keyResponseFormat:'encrypted-envelope'});}
        finally{bytes?.fill(0);}
      }
    }
    return checkedResponse(response,{signal:options.signal,mode:'hls'});
  };
  const run=async(url,options={})=>{
    const pageMode=getMode()==='original-page';
    const fetchImpl=pageMode?pageFetch:directFetch;
    if(typeof fetchImpl!=='function')throw hlsError('REQUEST_MODE_UNAVAILABLE','현재 작업에서 사용할 수 있는 요청 경로가 없습니다.');
    return attempt(fetchImpl,url,options);
  };
  run.takePlayerKey=(url,keyId,context)=>{
    const key=playerKey?.takeStagedCryptoKey?.(url,keyId,context) || null;
    if(key)onKeyRecovery({keyResponseFormat:'encrypted-envelope',keyRecovery:'success',keySource:'player-cache'});
    return key;
  };
  run.managesTimeout=true;
  return run;
}
