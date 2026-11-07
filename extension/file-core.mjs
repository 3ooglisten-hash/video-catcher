import {httpURL} from './media.mjs';
import {PREFIX_LIMIT,validateFilePrefix,responseLength} from './response-check.mjs';
export const BUFFER_LIMIT = 512 * 1024 * 1024;

export function transferError(code, message) {
  return Object.assign(new Error(message), {code,safeMessage:message});
}
export function explainTransfer(error) {
  if (error.name === 'AbortError') return '저장을 취소했습니다.';
  if (error.name === 'TimeoutError') return '서버가 45초 동안 응답하지 않았습니다. 다시 시도해 주세요. (TIMEOUT)';
  if (error.name === 'NotAllowedError') return '선택한 파일에 쓸 권한이 없습니다. 다시 저장 위치를 선택해 주세요. (FILE_PERMISSION)';
  if (error.name === 'SecurityError') return '브라우저에서 직접 저장을 허용하지 않았습니다. 아래 대체 저장 버튼을 이용해 주세요. (FILE_PICKER_SECURITY)';
  if(error.name==='QuotaExceededError')return '저장 공간이 부족합니다. 다른 저장 위치를 선택해 주세요. (FILE_NO_SPACE)';
  if(['file-write','file-commit'].includes(error.stage))return '파일을 기록하거나 확정하지 못했습니다. 저장 공간과 폴더 권한을 확인해 주세요. (FILE_WRITE_FAILED)';
  if (error instanceof TypeError) return '영상 서버에 연결하지 못했습니다. 페이지를 새로고침하고 다시 재생해 주세요. (NETWORK_FETCH_FAILED)';
  const message = error.message || '저장에 실패했습니다.';
  return `${message}${error.code && !message.includes(`(${error.code})`) ? ` (${error.code})` : ''}`;
}

// Writable.close commits the file only after a complete and validated response.
// On error or cancellation, abort preserves any existing file at that location.
export async function transferFile(url, {signal, writable, onProgress = () => {}, maxBytes = BUFFER_LIMIT, fetchImpl = fetch} = {}) {
  if (!httpURL(url)) throw transferError('INVALID_URL', '올바른 영상 주소가 아닙니다.');
  const controller = new AbortController();
  const abort = () => {controller.abort(signal.reason);void reader?.cancel(signal.reason).catch(()=>{});if(!committing)void writable?.abort().catch(()=>{});};
  let reader,committing=false;
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener('abort', abort, {once:true});
  let timer, response, bytes = 0, total = 0, done = false,expected=null;
  let stage = 'file-fetch', responseType = '';
  const chunks = [];
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => {controller.abort(new DOMException('응답 시간 초과','TimeoutError'));void reader?.cancel().catch(()=>{});},45000); };
  try {
    controller.signal.throwIfAborted();
    if(!fetchImpl.managesTimeout)arm();
    response = await fetchImpl(url, {credentials:'omit', signal:controller.signal});
    clearTimeout(timer);
    const rawType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    responseType = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(rawType) ? rawType : '';
    if (!response.ok) {
      const hint = response.status === 401 || response.status === 403 ? '원본 페이지를 새로고침하고 재생한 뒤 확장에서 다시 선택해 주세요.' : '잠시 후 다시 시도해 주세요.';
      throw transferError(`HTTP_${response.status}`, `영상 서버가 요청을 거부했습니다. ${hint}`);
    }
    const mime = (response.headers.get('content-type') || '').toLowerCase();
    if (/mpegurl|dash\+xml/.test(mime)) throw transferError('PLAYLIST_AS_FILE', '일반 파일이 아닌 스트리밍 재생목록입니다. 원본 페이지를 새로고침하고 HLS 항목으로 선택해 주세요.');
    expected=responseLength(response,{wholeFile:true});total=expected || 0;
    if (!writable && total > maxBytes) throw transferError('BUFFER_LIMIT', '대체 저장은 최대 512 MiB입니다. 기본 저장 시작 버튼으로 디스크에 직접 저장해 주세요.');
    if (!response.body) throw transferError('EMPTY_RESPONSE', '서버 응답에 영상 데이터가 없습니다.');
    reader = response.body.getReader();
    const prefix=new Uint8Array(PREFIX_LIMIT);let prefixLength=0,validated=false;
    const write=async value=>{
      if(!value.length)return;controller.signal.throwIfAborted();
      if(writable){stage='file-write';await writable.write(value);stage='file-read';}else chunks.push(value);
    };
    stage = 'file-read';
    onProgress({bytes,total});
    while (true) {
      controller.signal.throwIfAborted();
      arm();
      const result = await reader.read();
      clearTimeout(timer);
      if (result.done) break;
      bytes += result.value.byteLength;
      if(expected!==null && bytes>expected)throw transferError('SIZE_MISMATCH','파일의 수신량이 서버가 알린 크기를 초과했습니다.');
      if (!writable && bytes > maxBytes) throw transferError('BUFFER_LIMIT', '대체 저장은 최대 512 MiB입니다. 기본 저장 시작 버튼을 이용해 주세요.');
      if(!validated){
        const count=Math.min(prefix.length-prefixLength,result.value.length);prefix.set(result.value.subarray(0,count),prefixLength);prefixLength+=count;
        if(prefixLength===prefix.length){validateFilePrefix(prefix,mime);validated=true;await write(prefix);await write(result.value.subarray(count));}
      }else await write(result.value);
      onProgress({bytes,total});
    }
    controller.signal.throwIfAborted();
    if (!bytes) throw transferError('EMPTY_RESPONSE', '영상 파일이 비어 있습니다.');
    if (expected!==null && bytes !== expected) throw transferError('SIZE_MISMATCH', '파일을 끝까지 받지 못했습니다. 다시 시도해 주세요.');
    if(!validated){validateFilePrefix(prefix.subarray(0,prefixLength),mime);await write(prefix.subarray(0,prefixLength));}
    controller.signal.throwIfAborted();
    if (writable) {stage='file-commit';onProgress({bytes,total,phase:'commit'});controller.signal.throwIfAborted();committing=true;await writable.close();}
    done = true;
    return {bytes,integrity:expected===null?'transport-only':'length-verified', blob:writable ? null : new Blob(chunks, {type:mime || 'application/octet-stream'})};
  } catch (error) {
    if (writable) await writable.abort().catch(() => {});
    const failure = controller.signal.aborted ? controller.signal.reason : error;
    throw Object.assign(failure,{stage,httpStatus:response?.status || null,responseType,bytesReceived:bytes});
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (!done) {
      if (reader) await reader.cancel().catch(() => {});
      else await response?.body?.cancel().catch(() => {});
    }
    reader?.releaseLock();
  }
}
