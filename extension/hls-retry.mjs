import {normalizeHlsError} from './hls-errors.mjs';

export const SEGMENT_RETRIES=2;
const delays=[1000,2500];
const transient=new Set(['NETWORK_FAILED','NETWORK_TIMEOUT','PAGE_FETCH_FAILED','HTTP_408','HTTP_429','HTTP_500','HTTP_502','HTTP_503','HTTP_504']);
export function retryAfterMilliseconds(value,now=Date.now()){
  if(!value)return 0;
  const seconds=/^\d+(?:\.\d+)?$/.test(value.trim())?Number(value)*1000:Date.parse(value)-now;
  // A long server cooldown must not be shortened into an early retry.
  return Number.isFinite(seconds)?Math.max(0,Math.ceil(seconds)):0;
}
export function retryableSegmentError(error){
  return transient.has(error?.code) || (error?.code==='HLS_SIZE_MISMATCH' && error?.incompleteBody===true);
}
export function retryDelay(ms,signal){
  return new Promise((resolve,reject)=>{
    if(signal?.aborted){reject(signal.reason);return;}
    const abort=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);reject(signal.reason);};
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},ms);
    signal?.addEventListener('abort',abort,{once:true});
  });
}
// Retry a whole buffered network read, before decryption, remuxing or writes.
// Failed partial bodies never reach the file. No URLs, headers or keys in events.
export async function retrySegment(read,{signal,onRetry=()=>{},wait=retryDelay}={}){
  for(let retryCount=0;;retryCount++){
    signal?.throwIfAborted();
    try{return await read();}
    catch(cause){
      signal?.throwIfAborted();
      const error=normalizeHlsError(cause);
      error.retryCount=retryCount;
      if(retryCount>=SEGMENT_RETRIES || !retryableSegmentError(error) || error.retryAfterMs>30000)throw error;
      const delayMs=Math.max(delays[retryCount],error.retryAfterMs || 0);
      onRetry({retryAttempt:retryCount+1,retryLimit:SEGMENT_RETRIES,retryDelayMs:delayMs,retryErrorCode:error.code});
      await wait(delayMs,signal);
    }
  }
}
