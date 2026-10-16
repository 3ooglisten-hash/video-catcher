import {httpURL} from './media.mjs';
import {hlsError,normalizeHlsError} from './hls-errors.mjs';

// WebCrypto CBC validates padding on a complete segment. Bound that buffer;
// ordinary HLS stays streamed and the total direct-save size is not capped.
export const MAX_ENCRYPTED_SEGMENT_BYTES=64*1024*1024;
export const HLS_CRYPTO_KEY_CACHE_TTL_MS=10*60_000;
const knownMethods=new Set(['NONE','AES-128','SAMPLE-AES','SAMPLE-AES-CTR']);
export function encryptionDetails(entry={}) {
  const format=entry.KEYFORMAT || 'identity';
  return {encryptionMethod:knownMethods.has(entry.METHOD)?entry.METHOD:'unknown',
    keyFormat:format==='identity'?'identity':format==='com.apple.streamingkeydelivery'?'fairplay':format==='urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed'?'widevine':format==='com.microsoft.playready' || format==='urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95'?'playready':'other'};
}
export function parseEncryption(entry,base,id,{session=false}={}) {
  const details=encryptionDetails(entry);
  const fail=(code,message)=>{throw hlsError(code,message,details);};
  if(entry.METHOD==='NONE') {
    if(session || Object.keys(entry).some(k=>k!=='METHOD'))fail('HLS_KEY_INVALID','암호화 해제 표시 형식이 올바르지 않습니다.');
    return null;
  }
  if(['fairplay','widevine','playready'].includes(details.keyFormat))fail('HLS_DRM_UNSUPPORTED','DRM 키 형식을 사용하는 영상입니다. 이 확장에서는 저장을 지원하지 않습니다.');
  if(entry.METHOD!=='AES-128' || details.keyFormat!=='identity' || (entry.KEYFORMATVERSIONS!==undefined && entry.KEYFORMATVERSIONS!=='1'))fail('HLS_ENCRYPTION_METHOD_UNSUPPORTED','지원하지 않는 HLS 암호화 방식입니다. AES-128의 일반 키 형식(identity)만 지원합니다.');
  const url=entry.URI && !entry.URI.includes('{$') && httpURL(entry.URI,base);
  if(!url)fail('HLS_KEY_INVALID','암호화 키 주소가 없거나 HTTP/HTTPS 주소가 아닙니다.');
  let iv=null;
  if(entry.IV!==undefined){
    if(!/^0x[0-9a-f]{1,32}$/i.test(entry.IV))fail('HLS_IV_INVALID','암호화 초기값(IV)의 형식이 올바르지 않습니다.');
    iv=entry.IV.slice(2).padStart(32,'0').toLowerCase();
  }
  return {url,iv,id};
}
export function segmentEncryption(key,sequence,{init=false}={}) {
  if(!key)return null;
  if(init && !key.iv)throw hlsError('HLS_IV_REQUIRED','암호화된 초기화 파일에 명시적인 IV가 없어 저장할 수 없습니다.',{encryptionMethod:'AES-128',keyFormat:'identity'});
  return {...key,iv:key.iv || sequence.toString(16).padStart(32,'0')};
}
export function createHlsDecryptor({readKey,takeKey,keyCache,signal,subtle=globalThis.crypto?.subtle}={}) {
  // Cache only the current KEY declaration. A repeated URL under a new KEY
  // tag must be fetched again, since its server-side key may have rotated.
  // The optional job-scoped map retains non-extractable CryptoKeys across an
  // explicit restart after a later segment fails.
  let cachedId,cachedURL,cachedKey;
  const persistentCache=keyCache instanceof Map?keyCache:null;
  const cacheKey=(id,url)=>`${id}\u0000${url}`;
  return async(piece,bytes)=>{
    const key=piece.encryption;
    if(!key)return bytes;
    const details={encryptionMethod:'AES-128',keyFormat:'identity'};
    try {
      signal?.throwIfAborted();
      if(!subtle)throw hlsError('HLS_CRYPTO_UNAVAILABLE','브라우저 암호화 API를 사용할 수 없습니다. 확장 저장 탭에서 다시 시도해 주세요.');
      if(!bytes.length || bytes.length%16)throw hlsError('HLS_CIPHERTEXT_INVALID','암호화된 영상 구간의 길이가 올바르지 않습니다. 불완전한 파일은 저장하지 않았습니다.');
      if(cachedId!==key.id || cachedURL!==key.url || !cachedKey){
        const persistent=persistentCache?.get(cacheKey(key.id,key.url));
        if(persistent && Date.now()<persistent.expiresAt && persistent.cryptoKey?.type==='secret' && persistent.cryptoKey.algorithm?.name==='AES-CBC' && persistent.cryptoKey.extractable===false && persistent.cryptoKey.usages?.includes('decrypt')){
          cachedId=key.id;cachedURL=key.url;cachedKey=persistent.cryptoKey;
        }else if(persistent){
          persistentCache.delete(cacheKey(key.id,key.url));
        }
      }
      if(cachedId!==key.id || cachedURL!==key.url || !cachedKey){
        const context={url:piece.url,sequence:piece.sequence,range:piece.range || null,iv:key.iv};
        let raw;
        try {
          const staged=takeKey?.(key.url,key.id,context);
          if(staged && staged.type==='secret' && staged.algorithm?.name==='AES-CBC' && staged.extractable===false && staged.usages?.includes('decrypt'))cachedKey=staged;
          else {
            raw=await readKey(key.url,context);
            signal?.throwIfAborted();
            if(raw.length!==16)throw hlsError('HLS_KEY_SIZE','서버가 올바른 16바이트 HLS 키를 반환하지 않았습니다. 원본 페이지에서 다시 재생해 주세요.');
            cachedKey=await subtle.importKey('raw',raw,{name:'AES-CBC'},false,['decrypt']);
          }
          signal?.throwIfAborted();
          cachedId=key.id;cachedURL=key.url;
          if(persistentCache){
            const expiresAt=Date.now()+HLS_CRYPTO_KEY_CACHE_TTL_MS;
            persistentCache.set(cacheKey(key.id,key.url),{cryptoKey:cachedKey,expiresAt});
            const cleanup=setTimeout(()=>{const now=Date.now();for(const [id,value] of persistentCache)if(value.expiresAt<=now)persistentCache.delete(id);},HLS_CRYPTO_KEY_CACHE_TTL_MS);
            cleanup?.unref?.();
          }
        }catch(error){throw normalizeHlsError(error,{stage:'key-fetch'});}
        finally{raw?.fill(0);}
      }
      const iv=Uint8Array.from(key.iv.match(/../g),hex=>parseInt(hex,16));
      let plain;
      try {plain=new Uint8Array(await subtle.decrypt({name:'AES-CBC',iv},cachedKey,bytes));}
      catch {throw hlsError('HLS_DECRYPT_FAILED','HLS 키와 영상 구간이 맞지 않거나 데이터가 손상되었습니다. 원본 페이지에서 다시 재생한 뒤 새 저장 작업을 시작해 주세요.',{stage:'segment-decrypt'});}
      signal?.throwIfAborted();return plain;
    }catch(error){throw normalizeHlsError(error,details);}
  };
}
