import {createHlsDecryptor,MAX_ENCRYPTED_SEGMENT_BYTES} from './hls-crypto.mjs';
import {httpURL} from './media.mjs';
import {responseBodyKind,validateHlsResponse,validateHlsSegment,request} from './hls-core.mjs';
import {hlsError,normalizeHlsError} from './hls-errors.mjs';
import {responseLength} from './response-check.mjs';

// Keep only an 8 KB validation prefix and the current network chunk in memory.
// Await each write before reading more; close commits only a complete playlist.
export async function streamHls(playlist,{writable,signal,fetchImpl=fetch,onProgress=()=>{}}={}) {
  if (playlist?.type!=='media') {await writable?.abort().catch(()=>{});throw hlsError('HLS_NOT_READY','먼저 화질을 선택해 주세요.');}
  if (playlist?.archive) {await writable?.abort().catch(()=>{});throw hlsError('HLS_ARCHIVE_REQUIRED','구간 전환이 있는 영상은 원본 HLS ZIP으로 저장해 주세요.');}
  const pieces=playlist?.type==='media' ? [...(playlist.init?[{...playlist.init,mp4:true,isInit:true}]:[]),...playlist.segments.map(p=>({...p,mp4:!!playlist.init,isInit:false}))] : [];
  return streamHlsPieces(pieces,{writable,signal,fetchImpl,onProgress});
}

// Shared transport for ordinary media files and individual ZIP entries.
// ZIP hooks run inside the same abort/commit transaction as the media bytes.
export async function streamHlsPieces(pieces,{writable,signal,fetchImpl=fetch,onProgress=()=>{},onPieceStart=async()=>{},onPieceEnd=async()=>{},readPiece}={}) {
  if (!writable) throw hlsError('HLS_WRITER_REQUIRED','저장할 파일을 먼저 선택해 주세요.');
  const controller=new AbortController();
  const decrypt=createHlsDecryptor({signal:controller.signal,takeKey:fetchImpl.takePlayerKey,readKey:async (url,context)=>(await request(url,null,16,controller.signal,fetchImpl,'key',context)).bytes});
  let committing=false,reader;
  const abort=()=>{controller.abort(signal.reason);void reader?.cancel(signal.reason).catch(()=>{});if(!committing)void writable.abort().catch(()=>{});};
  if (signal?.aborted) abort(); else signal?.addEventListener('abort',abort,{once:true});
  let timer,response,total=0,index=0,stage='segment-fetch',meta={};
  const arm=()=>{clearTimeout(timer);timer=setTimeout(()=>{controller.abort(new DOMException('Timeout','TimeoutError'));void reader?.cancel().catch(()=>{});},45000);};
  try {
    if (!pieces.length) throw hlsError('HLS_SEGMENTS_EMPTY','저장할 영상 구간을 찾지 못했습니다.');
    for (index=0;index<pieces.length;index++) {
      const piece=pieces[index],fetchStage=piece.isInit ? 'init-fetch' : 'segment-fetch';
      stage=fetchStage;meta={};response=undefined;
      controller.signal.throwIfAborted();
      if (!httpURL(piece.url)) throw hlsError('HLS_URL_INVALID','올바르지 않은 영상 주소입니다.');
      stage='file-write';await onPieceStart(piece,index);controller.signal.throwIfAborted();stage=fetchStage;
      if(readPiece){
        // Already downloaded, decrypted and validated into the resumable spool.
        const bytes=await readPiece(piece);
        controller.signal.throwIfAborted();
        for(let offset=0;offset<bytes.length;offset+=1024*1024){
          controller.signal.throwIfAborted();stage='file-write';
          const part=bytes.subarray(offset,offset+1024*1024);await writable.write(part);total+=part.length;
        }
        stage='file-write';await onPieceEnd(piece,index);controller.signal.throwIfAborted();stage=fetchStage;
        onProgress({completed:index+1,count:pieces.length,bytes:total});continue;
      }
      if(piece.encryption){
        const result=await request(piece.url,piece.range,MAX_ENCRYPTED_SEGMENT_BYTES,controller.signal,fetchImpl,'encrypted');
        meta={httpStatus:result.httpStatus,responseType:result.responseType,encryptionMethod:'AES-128',keyFormat:'identity'};
        const bytes=await decrypt(piece,result.bytes);
        validateHlsSegment(bytes,{mp4:piece.mp4,isInit:piece.isInit,byteLength:bytes.length});
        // Commit only validated plaintext, never keys or ciphertext. Bound each
        // disk write so cancellation and backpressure work for large segments.
        for(let offset=0;offset<bytes.length;offset+=256*1024){
          controller.signal.throwIfAborted();stage='file-write';
          const part=bytes.subarray(offset,offset+256*1024);await writable.write(part);total+=part.length;
          onProgress({completed:index,count:pieces.length,bytes:total});
        }
        controller.signal.throwIfAborted();stage='file-write';await onPieceEnd(piece,index);stage=fetchStage;
        onProgress({completed:index+1,count:pieces.length,bytes:total});continue;
      }
      if(!fetchImpl.managesTimeout)arm();
      response=await fetchImpl(piece.url,{credentials:'omit',signal:controller.signal,mediaStage:fetchStage,headers:piece.range?{Range:`bytes=${piece.range.start}-${piece.range.end}`}:{}});
      clearTimeout(timer);
      const mime=(response.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
      meta={httpStatus:response.status,responseType:/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)?mime:''};
      validateHlsResponse(response,piece.range);
      if (!response.body) throw hlsError('HLS_RESPONSE_EMPTY','서버 응답이 비어 있습니다.');
      let expected;
      try {expected=responseLength(response,{range:piece.range});}
      catch {throw hlsError('HLS_SIZE_MISMATCH','영상 구간의 크기나 바이트 범위가 올바르지 않습니다.');}
      const prefix=new Uint8Array(8192);
      let prefixLength=0,received=0,validated=false;
      const validate=complete=>{
        const head=prefix.subarray(0,prefixLength);
        meta.bodyKind=responseBodyKind(head);
        if (meta.bodyKind==='html') throw hlsError('HLS_HTML_RESPONSE','서버가 영상 대신 HTML 문서를 반환했습니다. 원본 페이지에서 영상이 재생되는지 확인해 주세요.');
        validateHlsSegment(head,{mp4:piece.mp4,isInit:piece.isInit,byteLength:complete?received:undefined});
      };
      const write=async bytes=>{
        if (!bytes.length) return;
        controller.signal.throwIfAborted();stage='file-write';
        await writable.write(bytes);
        total+=bytes.length;stage=fetchStage;
        onProgress({completed:index,count:pieces.length,bytes:total});
      };
      reader=response.body.getReader();
      while (true) {
        controller.signal.throwIfAborted();arm();
        const {done,value}=await reader.read();clearTimeout(timer);
        if (done) break;
        received+=value.byteLength;
        if (expected!==null && received>expected) throw hlsError('HLS_SIZE_MISMATCH','영상 구간의 크기가 올바르지 않습니다.');
        if (!validated) {
          const count=Math.min(prefix.length-prefixLength,value.length);
          prefix.set(value.subarray(0,count),prefixLength);prefixLength+=count;
          if (prefixLength<prefix.length) continue;
          validate(false);validated=true;
          await write(prefix);await write(value.subarray(count));
        } else await write(value);
      }
      controller.signal.throwIfAborted();
      if (expected!==null && received!==expected) throw hlsError('HLS_SIZE_MISMATCH','영상 구간을 끝까지 받지 못했습니다. 불완전한 파일은 저장하지 않았습니다.');
      validate(true);
      if (!validated) await write(prefix.subarray(0,prefixLength));
      reader.releaseLock();reader=undefined;response=undefined;
      stage='file-write';await onPieceEnd(piece,index);controller.signal.throwIfAborted();stage=fetchStage;
      onProgress({completed:index+1,count:pieces.length,bytes:total});
    }
    controller.signal.throwIfAborted();stage='file-commit';onProgress({completed:pieces.length,count:pieces.length,bytes:total,phase:'commit'});controller.signal.throwIfAborted();
    committing=true;await writable.close();
    return {bytes:total};
  } catch(error) {
    const failure=controller.signal.aborted ? controller.signal.reason : error;
    controller.abort();
    if (reader) await reader.cancel().catch(()=>{});
    else await response?.body?.cancel().catch(()=>{});
    await writable.abort().catch(()=>{});
    const normalized=!signal?.aborted && ['file-write','file-commit'].includes(stage) && failure?.code!=='HLS_SIZE_LIMIT' ? hlsError('HLS_FILE_WRITE','파일에 기록하지 못했습니다. 저장 공간과 폴더 권한을 확인해 주세요.') : failure;
    throw normalizeHlsError(normalized,{...(normalized.stage==='key-fetch'?{}:meta),stage:normalized.stage || stage,segmentIndex:Math.min(index+1,pieces.length),segmentCount:pieces.length,bytesReceived:total});
  } finally {
    clearTimeout(timer);signal?.removeEventListener('abort',abort);reader?.releaseLock();
  }
}
