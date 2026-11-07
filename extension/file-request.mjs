import {checkedResponse,idleNetwork} from './response-check.mjs';
import {assertNoRedirectResponse,assertRequestTarget,extensionFetchOptions} from './network-security.mjs';
// A denied or failed direct request never changes execution context. The user
// can explicitly start a new attempt in the original document if appropriate.
export function createFileFetch({directFetch=fetch,pageFetch,getMode=()=> 'extension',allowHttp=()=>false,allowedOrigins=()=>undefined}={}){
  const run=async(url,options={})=>{
    const mode=getMode();
    const policy={allowHttp:!!allowHttp(),allowedOrigins:allowedOrigins(),purpose:options.mediaStage==='key-fetch'?'key':'media'};
    assertRequestTarget(url,policy);
    const fetchImpl=mode==='original-page'?pageFetch:directFetch;
    if(typeof fetchImpl!=='function')throw Object.assign(new Error('현재 작업에서 사용할 수 있는 요청 경로가 없습니다.'),{code:'REQUEST_MODE_UNAVAILABLE'});
    const network=idleNetwork(options.signal);
    try{
      const outgoing=mode==='original-page'
        ? {...options,credentials:'same-origin',signal:network.signal}
        : directFetch===globalThis.fetch
          ? extensionFetchOptions(url,options,undefined,policy)
          : {...options,credentials:'omit',redirect:'manual'};
      const response=await network.wait(()=>fetchImpl(url,{...outgoing,signal:network.signal}));
      assertNoRedirectResponse(response);
      // A resumed range starts mid-file: its first bytes are not a file header.
      return await checkedResponse(response,{signal:options.signal,mode:options.mediaPartial?'none':'file'});
    }finally{network.dispose();}
  };
  run.managesTimeout=true;
  return run;
}
