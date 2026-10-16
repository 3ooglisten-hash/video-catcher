import {bodyKind,idleNetwork,responseLength} from './response-check.mjs';
import {hlsError,normalizeHlsError} from './hls-errors.mjs';
export const KEY_RESPONSE_LIMIT=8192;

// Inspect a bounded key response as data. A valid identity key is exactly
// 16 arbitrary bytes, even when those bytes resemble HTML or JSON.
export async function checkedKeyResponse(response,{signal}={}) {
  if(!response.ok)return response;
  const mime=(response.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
  const meta={stage:'key-fetch',httpStatus:response.status,responseType:/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)?mime:''};
  const network=idleNetwork(signal);let reader;
  const cancel=()=>{void reader?.cancel(network.signal.reason).catch(()=>{});};
  network.signal.addEventListener('abort',cancel,{once:true});
  try {
    if(response.status!==200)throw hlsError('HLS_PARTIAL_RESPONSE','서버가 완전한 HLS 키를 반환하지 않았습니다.');
    const expected=responseLength(response);
    if(expected>KEY_RESPONSE_LIMIT)throw hlsError('HLS_KEY_RESPONSE_SIZE_LIMIT','HLS 키 응답이 8 KiB 제한을 초과했습니다.');
    if(!response.body)throw hlsError('HLS_KEY_SIZE','서버가 HLS 키를 반환하지 않았습니다.');
    reader=response.body.getReader();const prefix=new Uint8Array(KEY_RESPONSE_LIMIT);let length=0;
    while(true){
      const {done,value}=await network.wait(()=>reader.read());network.signal.throwIfAborted();if(done)break;
      if(length+value.length>KEY_RESPONSE_LIMIT)throw hlsError('HLS_KEY_RESPONSE_SIZE_LIMIT','HLS 키 응답이 8 KiB 제한을 초과했습니다.');
      prefix.set(value,length);length+=value.length;
    }
    if(expected!==null && expected!==length)throw hlsError('HLS_SIZE_MISMATCH','HLS 키 응답을 끝까지 받지 못했습니다.');
    if(length===16){const result=new Response(prefix.slice(0,16),{status:200,headers:response.headers});Object.defineProperty(result,'url',{value:response.url});prefix.fill(0);return result;}
    meta.bodyKind=bodyKind(prefix.subarray(0,length));
    if(meta.bodyKind==='json'){
      let data;try{data=JSON.parse(new TextDecoder().decode(prefix.subarray(0,length)));}catch{}
      const envelope=data && typeof data==='object' && !Array.isArray(data) &&
        ['bytecode_cipher','bytecode_nonce','session_seed','encrypted_key'].every(k=>typeof data[k]==='string') && typeof data.version==='number' && typeof data.key_length==='number';
      meta.keyResponseFormat=envelope?'encrypted-envelope':'json';
      throw hlsError(envelope?'HLS_KEY_ENVELOPE':'HLS_KEY_JSON_RESPONSE',envelope?'서버가 전용 플레이어용 키 응답을 반환했습니다. 원본 플레이어에 준비된 AES-128 키를 확인합니다.':'서버가 16바이트 HLS 키 대신 JSON을 반환했습니다. 원본 페이지에서 재생 상태를 확인해 주세요.');
    }
    if(meta.bodyKind==='html')throw hlsError('HLS_KEY_HTML_RESPONSE','서버가 HLS 키 대신 웹페이지를 반환했습니다. 원본 페이지에서 다시 재생해 주세요.');
    throw hlsError('HLS_KEY_SIZE','서버가 올바른 16바이트 HLS 키를 반환하지 않았습니다.');
  }catch(error){await reader?.cancel().catch(()=>{});if(!reader)await response.body?.cancel().catch(()=>{});throw normalizeHlsError(network.signal.aborted?network.signal.reason:error,meta);}
  finally{network.dispose();network.signal.removeEventListener('abort',cancel);reader?.releaseLock();}
}
